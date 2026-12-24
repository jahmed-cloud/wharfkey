'use strict';
// Kubernetes: Deployments and StatefulSets through kubectl, grouped by context + namespace.
// Only local clusters (kind, k3d, minikube, Docker/Rancher/Podman Desktop, anything on localhost) are
// read by default. Remote contexts (AKS, EKS, ...) stay off until switched on in the portal's Sources.
// "Stop" scales a workload to 0 and remembers the old replica count in an annotation; "Start" restores it.

const { spawn } = require('node:child_process');
const { run, cleanErr, refreshPathFromRegistry, detectLogins, describePort, freePort } = require('./util');

const KUBECTL = process.env.PORTAL_KUBECTL || 'kubectl';
const ANNOTATION = 'portal.local/replicas';
const SYSTEM_NS = /^(kube-system|kube-public|kube-node-lease|local-path-storage)$/;
const LOCAL_NAME = /^(kind-|k3d-|minikube|docker-desktop|desktop|rancher-desktop|orbstack|colima|microk8s|k3s|podman)/i;
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|::1|0\.0\.0\.0|host\.docker\.internal|kubernetes\.docker\.internal|host\.containers\.internal)$/i;
const DNS_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet']);

function isLocalContext(name, server) {
  let host = '';
  try {
    host = new URL(server).hostname.replace(/^\[|\]$/g, '');
  } catch {
    /* no server */
  }
  return LOCAL_HOST.test(host) || LOCAL_NAME.test(name);
}

function createKube({ exec = run, getSettings, spawnFn = spawn }) {
  const kubectl = (args, opts) => exec(KUBECTL, args, opts);
  const state = {
    installed: null,
    version: '',
    checkedAt: 0,
    contexts: [],
    current: '',
    items: [],
    errors: {},
    refreshedAt: 0,
  };
  const envById = new Map();
  const forwards = new Map(); // key -> { child, localPort, context, namespace, service, port, containerPort, itemId }
  const forwardErrors = new Map();
  let refreshing = null;

  const settings = () => {
    const s = (getSettings && getSettings()) || {};
    return { contexts: (s.kube && s.kube.contexts) || {}, showSystemNamespaces: Boolean(s.kube && s.kube.showSystemNamespaces) };
  };

  async function checkInstalled() {
    if (state.installed !== null && Date.now() - state.checkedAt < 60000) return state.installed;
    let r = await kubectl(['version', '--client', '-o', 'json'], { timeout: 15000 });
    if (r.notFound && refreshPathFromRegistry()) r = await kubectl(['version', '--client', '-o', 'json'], { timeout: 15000 });
    state.checkedAt = Date.now();
    state.installed = !r.notFound;
    try {
      state.version = JSON.parse(r.out).clientVersion.gitVersion || '';
    } catch {
      state.version = '';
    }
    return state.installed;
  }

  async function loadContexts() {
    const r = await kubectl(['config', 'view', '-o', 'json'], { timeout: 15000 });
    if (r.code !== 0) {
      state.contexts = [];
      return;
    }
    let cfg = {};
    try {
      cfg = JSON.parse(r.out) || {};
    } catch {
      cfg = {};
    }
    const servers = new Map((cfg.clusters || []).map((c) => [c.name, (c.cluster && c.cluster.server) || '']));
    const chosen = settings().contexts;
    state.current = cfg['current-context'] || '';
    state.contexts = (cfg.contexts || []).map((c) => {
      const server = servers.get(c.context && c.context.cluster) || '';
      const local = isLocalContext(c.name, server);
      return { name: c.name, server, local, enabled: chosen[c.name] ?? local };
    });
  }

  function enabledContext(name) {
    return state.contexts.find((c) => c.name === name && c.enabled);
  }

  // Values for env vars that come from Secrets (only the Secrets the workloads point at).
  async function fetchSecrets(context, refs) {
    const out = new Map();
    for (const [ns, names] of refs) {
      const r = await kubectl(['--context', context, '-n', ns, 'get', 'secret', ...names, '-o', 'json', '--request-timeout=8s', '--ignore-not-found'], { timeout: 15000 });
      if (r.code !== 0 || !r.out.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(r.out);
      } catch {
        continue;
      }
      for (const s of parsed.items || (parsed.kind === 'Secret' ? [parsed] : [])) {
        const data = {};
        for (const [k, v] of Object.entries(s.data || {})) data[k] = Buffer.from(v, 'base64').toString('utf8');
        out.set(`${ns}/${s.metadata.name}`, data);
      }
    }
    return out;
  }

  function workloadEnv(w, secrets) {
    const env = {};
    const containers = (w.spec.template && w.spec.template.spec && w.spec.template.spec.containers) || [];
    const ns = w.metadata.namespace;
    for (const c of containers) {
      for (const ef of c.envFrom || []) {
        if (ef.secretRef && ef.secretRef.name) {
          const data = secrets.get(`${ns}/${ef.secretRef.name}`) || {};
          for (const [k, v] of Object.entries(data)) env[(ef.prefix || '') + k] = v;
        }
      }
      for (const e of c.env || []) {
        if (typeof e.value === 'string') env[e.name] = e.value;
        else if (e.valueFrom && e.valueFrom.secretKeyRef) {
          const data = secrets.get(`${ns}/${e.valueFrom.secretKeyRef.name}`) || {};
          if (data[e.valueFrom.secretKeyRef.key] !== undefined) env[e.name] = data[e.valueFrom.secretKeyRef.key];
        }
      }
    }
    return env;
  }

  function secretRefs(workloads) {
    const refs = new Map();
    const add = (ns, name) => {
      if (!refs.has(ns)) refs.set(ns, new Set());
      refs.get(ns).add(name);
    };
    for (const w of workloads) {
      for (const c of (w.spec.template && w.spec.template.spec && w.spec.template.spec.containers) || []) {
        for (const ef of c.envFrom || []) if (ef.secretRef && ef.secretRef.name) add(w.metadata.namespace, ef.secretRef.name);
        for (const e of c.env || []) if (e.valueFrom && e.valueFrom.secretKeyRef) add(w.metadata.namespace, e.valueFrom.secretKeyRef.name);
      }
    }
    return new Map([...refs].map(([ns, set]) => [ns, [...set].filter((n) => DNS_NAME.test(n))]));
  }

  function selects(svc, podLabels) {
    const sel = svc.spec && svc.spec.selector;
    if (!sel || !Object.keys(sel).length) return false;
    return Object.entries(sel).every(([k, v]) => podLabels[k] === v);
  }

  function containerPortFor(port, w) {
    const tp = port.targetPort;
    if (typeof tp === 'number') return tp;
    if (typeof tp === 'string' && tp) {
      for (const c of w.spec.template.spec.containers || []) {
        const hit = (c.ports || []).find((p) => p.name === tp);
        if (hit) return hit.containerPort;
      }
    }
    return port.port;
  }

  function normalize(context, w, services, ingresses, secrets) {
    const ns = w.metadata.namespace;
    const name = w.metadata.name;
    const kind = w.kind;
    const id = `${context}|${ns}|${kind}|${name}`;
    const env = workloadEnv(w, secrets);
    envById.set(id, env);
    const desired = w.spec.replicas ?? 1;
    const ready = (w.status && w.status.readyReplicas) || 0;
    const saved = Number(((w.metadata.annotations || {})[ANNOTATION]) || 0);
    const podLabels = (w.spec.template && w.spec.template.metadata && w.spec.template.metadata.labels) || {};
    const images = ((w.spec.template && w.spec.template.spec && w.spec.template.spec.containers) || []).map((c) => c.image);

    const mine = services.filter((s) => s.metadata.namespace === ns && selects(s, podLabels));
    const published = [];
    const forwardPorts = [];
    for (const svc of mine) {
      const lb = (((svc.status || {}).loadBalancer || {}).ingress || [])[0];
      for (const p of svc.spec.ports || []) {
        if ((p.protocol || 'TCP') !== 'TCP') continue;
        const cport = containerPortFor(p, w);
        if (svc.spec.type === 'LoadBalancer' && lb && (lb.ip || lb.hostname)) {
          const host = lb.hostname || lb.ip;
          published.push({ ...describePort({ hostIp: '127.0.0.1', hostPort: p.port, containerPort: cport, env, host: host === '127.0.0.1' ? 'localhost' : host }), note: `LoadBalancer service ${svc.metadata.name}`, lanExposed: false });
        } else if ((svc.spec.type === 'NodePort' || svc.spec.type === 'LoadBalancer') && p.nodePort) {
          published.push({ ...describePort({ hostIp: '127.0.0.1', hostPort: p.nodePort, containerPort: cport, env }), note: `NodePort of service ${svc.metadata.name}: reachable on localhost only if your cluster maps node ports there`, lanExposed: false, hostPort: 0 });
        }
        forwardPorts.push({ service: svc.metadata.name, port: p.port, containerPort: cport, name: p.name || '' });
      }
    }
    const svcNames = new Set(mine.map((s) => s.metadata.name));
    for (const ing of ingresses.filter((i) => i.metadata.namespace === ns)) {
      const tlsHosts = new Set(((ing.spec && ing.spec.tls) || []).flatMap((t) => t.hosts || []));
      for (const rule of (ing.spec && ing.spec.rules) || []) {
        for (const path of (rule.http && rule.http.paths) || []) {
          const backend = path.backend && path.backend.service;
          if (!backend || !svcNames.has(backend.name)) continue;
          const host = rule.host || 'localhost';
          const url = `${tlsHosts.has(rule.host) ? 'https' : 'http'}://${host}${path.path || '/'}`;
          published.push({ kind: 'http', label: `${host}${path.path && path.path !== '/' ? path.path : ''}`, url, connection: '', protocol: 'tcp', hostPort: 0, lanExposed: false, sharedWith: [], note: `Ingress ${ing.metadata.name}` });
        }
      }
    }

    const { logins, secrets: otherSecrets } = detectLogins(env);
    return {
      engine: 'k8s',
      conn: 'k8s',
      place: 'Kubernetes',
      id,
      context,
      namespace: ns,
      kind,
      name,
      service: name,
      image: images.join(', '),
      state: desired === 0 ? 'stopped' : ready >= desired ? 'running' : 'starting',
      ready,
      desired,
      savedReplicas: saved,
      startedAt: 0,
      exitCode: 0,
      health: '',
      group: `k8s:${context}/${ns}`,
      groupLabel: ns,
      groupKind: 'k8s',
      groupSub: context,
      published,
      forwardPorts,
      internal: [],
      logins,
      secrets: otherSecrets,
    };
  }

  async function fetchContext(ctx) {
    const r = await kubectl([
      '--context', ctx.name, 'get', 'deployments.apps,statefulsets.apps,services,ingresses.networking.k8s.io',
      '-A', '-o', 'json', '--request-timeout=8s',
    ], { timeout: 20000 });
    if (r.code !== 0) {
      state.errors[ctx.name] = cleanErr(r.err).split('\n').slice(-2).join(' ') || 'kubectl failed';
      return [];
    }
    delete state.errors[ctx.name];
    let all = [];
    try {
      all = JSON.parse(r.out).items || [];
    } catch {
      state.errors[ctx.name] = 'Could not read kubectl output';
      return [];
    }
    const { showSystemNamespaces } = settings();
    all = all.filter((o) => showSystemNamespaces || !SYSTEM_NS.test(o.metadata.namespace));
    const workloads = all.filter((o) => WORKLOAD_KINDS.has(o.kind));
    const services = all.filter((o) => o.kind === 'Service');
    const ingresses = all.filter((o) => o.kind === 'Ingress');
    const secrets = await fetchSecrets(ctx.name, secretRefs(workloads));
    return workloads.map((w) => normalize(ctx.name, w, services, ingresses, secrets));
  }

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        if (!(await checkInstalled())) {
          state.items = [];
          state.contexts = [];
          return;
        }
        await loadContexts();
        const enabled = state.contexts.filter((c) => c.enabled);
        const results = await Promise.all(enabled.map(fetchContext));
        for (const name of Object.keys(state.errors)) if (!enabled.some((c) => c.name === name)) delete state.errors[name];
        state.items = results.flat();
        state.refreshedAt = Date.now();
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  // Cached view, refreshed in the background at most every 15 seconds.
  function snapshot() {
    if (Date.now() - state.refreshedAt > 15000 && !refreshing) refresh().catch(() => {});
    const items = state.items.map((it) => ({
      ...it,
      forwards: it.forwardPorts.map((fp) => {
        const key = forwardKey(it.context, it.namespace, fp.service, fp.port);
        const f = forwards.get(key);
        const env = envById.get(it.id) || {};
        const active = f ? describePort({ hostIp: '127.0.0.1', hostPort: f.localPort, containerPort: fp.containerPort, env }) : null;
        return { ...fp, key, active: active && { ...active, lanExposed: false }, error: forwardErrors.get(key) || '' };
      }),
    }));
    return {
      installed: state.installed,
      version: state.version,
      loading: state.installed === null || (state.refreshedAt === 0 && Boolean(refreshing)),
      current: state.current,
      contexts: state.contexts.map((c) => ({ ...c, error: state.errors[c.name] || '' })),
      items,
    };
  }

  function findItem({ context, namespace, kind, name }) {
    if (!enabledContext(context)) throw new Error('That Kubernetes context is not switched on in Sources');
    if (!DNS_NAME.test(namespace || '') || !DNS_NAME.test(name || '') || !WORKLOAD_KINDS.has(kind)) throw new Error('bad request');
    const it = state.items.find((i) => i.context === context && i.namespace === namespace && i.kind === kind && i.name === name);
    if (!it) throw new Error(`${kind} ${namespace}/${name} not found (refresh and try again)`);
    return it;
  }

  async function kubeOk(args, what) {
    const r = await kubectl(args, { timeout: 60000 });
    if (r.code !== 0) throw new Error(cleanErr(r.err) || `${what} failed`);
  }

  async function itemAction(ref, action, { skipRefresh } = {}) {
    const it = findItem(ref);
    const base = ['--context', it.context, '-n', it.namespace];
    const res = `${it.kind.toLowerCase()}/${it.name}`;
    if (action === 'stop') {
      if (it.desired > 0) await kubeOk([...base, 'annotate', res, `${ANNOTATION}=${it.desired}`, '--overwrite'], 'annotate');
      await kubeOk([...base, 'scale', res, '--replicas=0'], 'scale');
    } else if (action === 'start') {
      const n = it.desired > 0 ? it.desired : it.savedReplicas || 1;
      await kubeOk([...base, 'scale', res, `--replicas=${n}`], 'scale');
    } else if (action === 'restart') {
      await kubeOk([...base, 'rollout', 'restart', res], 'rollout restart');
    } else throw new Error('bad action');
    if (!skipRefresh) await refresh();
  }

  async function groupAction({ context, namespace }, action) {
    if (!enabledContext(context)) throw new Error('That Kubernetes context is not switched on in Sources');
    const members = state.items.filter((i) => i.context === context && i.namespace === namespace);
    if (!members.length) throw new Error('Nothing to do in that namespace');
    const errors = [];
    for (const m of members) {
      if (action === 'start' && m.desired > 0) continue;
      if (action === 'stop' && m.desired === 0) continue;
      try {
        await itemAction(m, action, { skipRefresh: true });
      } catch (e) {
        errors.push(`${m.name}: ${e.message}`);
      }
    }
    await refresh();
    if (errors.length) throw new Error(errors.join('\n'));
  }

  async function logs(ref, tail) {
    const it = findItem(ref);
    const r = await kubectl([
      '--context', it.context, '-n', it.namespace, 'logs', `${it.kind.toLowerCase()}/${it.name}`,
      `--tail=${tail}`, '--all-containers=true', '--prefix=true', '--request-timeout=15s',
    ], { timeout: 30000 });
    return r.both || cleanErr(r.err) || '(no output)';
  }

  const forwardKey = (context, namespace, service, port) => `${context}|${namespace}|${service}|${port}`;

  async function forwardStart({ context, namespace, service, port }) {
    if (!enabledContext(context)) throw new Error('That Kubernetes context is not switched on in Sources');
    if (!DNS_NAME.test(namespace || '') || !DNS_NAME.test(service || '')) throw new Error('bad request');
    const known = state.items.some((i) => i.context === context && i.namespace === namespace && i.forwardPorts.some((f) => f.service === service && f.port === Number(port)));
    if (!known) throw new Error('Unknown service port (refresh and try again)');
    const key = forwardKey(context, namespace, service, port);
    if (forwards.has(key)) return { localPort: forwards.get(key).localPort };
    forwardErrors.delete(key);
    const localPort = await freePort();
    const child = spawnFn(KUBECTL, ['--context', context, '-n', namespace, 'port-forward', `svc/${service}`, `${localPort}:${port}`, '--address', '127.0.0.1'], { windowsHide: true });
    let err = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(cleanErr(err) || 'kubectl port-forward did not start in time'));
      }, 15000);
      child.stdout.on('data', (d) => {
        if (/Forwarding from/.test(String(d))) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('exit', () => {
        clearTimeout(timer);
        reject(new Error(cleanErr(err) || 'kubectl port-forward stopped'));
      });
    });
    forwards.set(key, { child, localPort, context, namespace, service, port });
    child.on('exit', () => {
      if (forwards.get(key) && forwards.get(key).child === child) {
        forwards.delete(key);
        if (err.trim()) forwardErrors.set(key, cleanErr(err).split('\n').pop());
      }
    });
    return { localPort };
  }

  function forwardStop(key) {
    const f = forwards.get(key);
    if (!f) return;
    forwards.delete(key);
    f.child.kill();
  }

  function stopAllForwards() {
    for (const f of forwards.values()) {
      try {
        f.child.kill();
      } catch {
        /* already gone */
      }
    }
    forwards.clear();
  }

  return { refresh, snapshot, itemAction, groupAction, logs, forwardStart, forwardStop, stopAllForwards, isLocalContext };
}

module.exports = { createKube, isLocalContext };
