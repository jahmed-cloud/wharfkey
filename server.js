// Container Portal: one local page for your Podman, Docker and Kubernetes apps, with their URLs,
// ports and test logins, plus your own saved links. No dependencies: `node server.js` (or
// Start-Portal.ps1). Listens on 127.0.0.1 only. Saved logins are plain text in vault.json.
'use strict';

const http = require('node:http');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { flagPortClashes, tcpCheck } = require('./lib/util');
const { createPodman } = require('./lib/podman');
const { createDocker } = require('./lib/docker');
const { createKube } = require('./lib/kube');
const { createStore } = require('./lib/store');
const { createListeners } = require('./lib/listeners');

const PORT = Number(process.env.PORTAL_PORT || 9000);
const HOST = '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,200}$/;
const DOCKER_ID = /^[a-f0-9]{12,64}$/;
const UUID = /^[0-9a-f-]{36}$/;
const ACTIONS = new Set(['start', 'stop', 'restart']);

const store = createStore({ vaultFile: path.join(__dirname, 'vault.json'), settingsFile: path.join(__dirname, 'settings.json') });
const podman = createPodman();
const docker = createDocker();
const kube = createKube({ getSettings: () => store.settings });
const listeners = createListeners({ ownPort: PORT });

// ---------------------------------------------------------------------------------------------
// State

async function reach(url) {
  try {
    const u = new URL(url);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return '';
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    return (await tcpCheck(u.hostname.replace(/^\[|\]$/g, ''), port)) ? 'up' : 'down';
  } catch {
    return '';
  }
}

async function getState() {
  const [p, d, custom] = await Promise.all([
    podman.list(),
    docker.list().catch((e) => ({ ok: false, installed: true, status: { available: true, error: e.message }, items: [] })),
    Promise.all(store.vault.custom.map(async (c) => ({ ...c, reach: c.url ? await reach(c.url) : '' }))),
  ]);
  const k = kube.snapshot();
  const podmanIds = new Set(p.items.map((i) => i.id));
  const dockerItems = d.items.filter((i) => !podmanIds.has(i.id));
  const containers = [...p.items, ...dockerItems];
  flagPortClashes(containers);
  return {
    podman: { ok: p.ok, installed: p.installed !== false, error: p.error || '', machine: p.machine || { state: 'running' }, count: p.items.length },
    docker: { ...(d.status || {}), ok: d.ok, count: dockerItems.length },
    kube: { installed: k.installed, version: k.version, loading: k.loading, current: k.current, contexts: k.contexts, count: k.items.length, showSystemNamespaces: store.settings.kube.showSystemNamespaces },
    items: [...containers, ...k.items],
    vault: store.vault.apps,
    custom,
    portalPort: PORT,
  };
}

async function membersOf(engine, group) {
  const list = engine === 'podman' ? await podman.list() : await docker.list();
  if (!list.ok) throw new Error(list.error || `${engine} is not available`);
  const members = list.items.filter((c) => c.group === group);
  if (!members.length) throw new Error(`No containers in ${group}`);
  return members;
}

async function doAction(b) {
  const { engine, scope, action } = b;
  if (!ACTIONS.has(action)) throw Object.assign(new Error('bad action'), { status: 400 });
  if (engine === 'podman') {
    if (scope === 'item') {
      if (!NAME_RE.test(b.name || '')) throw Object.assign(new Error('bad name'), { status: 400 });
      return podman.itemAction(b.name, action);
    }
    return podman.groupAction(await membersOf('podman', String(b.group || '')), action);
  }
  if (engine === 'docker') {
    if (scope === 'item') {
      if (!DOCKER_ID.test(b.id || '')) throw Object.assign(new Error('bad id'), { status: 400 });
      return docker.itemAction(b.id, action);
    }
    return docker.groupAction(await membersOf('docker', String(b.group || '')), action);
  }
  if (engine === 'k8s') {
    if (scope === 'item') return kube.itemAction({ context: b.context, namespace: b.namespace, kind: b.kind, name: b.name }, action);
    return kube.groupAction({ context: b.context, namespace: b.namespace }, action);
  }
  throw Object.assign(new Error('unknown engine'), { status: 400 });
}

async function getLogs(q) {
  const tail = Math.min(Math.max(Number(q.get('tail')) || 300, 10), 5000);
  const engine = q.get('engine');
  if (engine === 'podman' && NAME_RE.test(q.get('name') || '')) return podman.logs(q.get('name'), tail);
  if (engine === 'docker' && DOCKER_ID.test(q.get('id') || '')) return docker.logs(q.get('id'), tail);
  if (engine === 'k8s') {
    return kube.logs({ context: q.get('context'), namespace: q.get('namespace'), kind: q.get('kind'), name: q.get('name') }, tail);
  }
  throw Object.assign(new Error('bad request'), { status: 400 });
}

// ---------------------------------------------------------------------------------------------
// HTTP

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; connect-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, 'Not found', 'text/plain');
  try {
    send(res, 200, await fsp.readFile(file), MIME[path.extname(file)] || 'application/octet-stream');
  } catch {
    send(res, 404, 'Not found', 'text/plain');
  }
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  if (m === 'GET' && p === '/api/state') return send(res, 200, await getState());
  if (m === 'POST' && p === '/api/action') {
    await doAction(await readBody(req));
    return send(res, 200, { ok: true });
  }
  if (m === 'GET' && p === '/api/logs') return send(res, 200, { text: await getLogs(url.searchParams) });

  const mm = p.match(/^\/api\/machine\/(start|stop|restart)$/);
  if (m === 'POST' && mm) {
    await podman.machineAction(mm[1]);
    return send(res, 200, { ok: true });
  }

  if (m === 'POST' && p === '/api/k8s/forward') {
    const b = await readBody(req);
    return send(res, 200, await kube.forwardStart({ context: b.context, namespace: b.namespace, service: b.service, port: Number(b.port) }));
  }
  if (m === 'POST' && p === '/api/k8s/forward/stop') {
    kube.forwardStop(String((await readBody(req)).key || ''));
    return send(res, 200, { ok: true });
  }
  if (m === 'PUT' && p === '/api/settings/kube') {
    await store.setKubeSettings(await readBody(req));
    await kube.refresh();
    return send(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/kube/refresh') {
    await kube.refresh();
    return send(res, 200, { ok: true });
  }

  if (m === 'GET' && p === '/api/listeners') return send(res, 200, { listeners: await listeners(url.searchParams.get('force') === '1') });

  if (p === '/api/vault/app' && (m === 'PUT' || m === 'DELETE')) {
    const b = await readBody(req);
    if (m === 'PUT') await store.setApp(b.key, b);
    else await store.deleteApp(b.key);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/vault/custom' && m === 'POST') return send(res, 200, await store.addCustom(await readBody(req)));
  const cm = p.match(/^\/api\/vault\/custom\/([^/]+)$/);
  if (cm && UUID.test(cm[1])) {
    if (m === 'PUT') return send(res, 200, await store.updateCustom(cm[1], await readBody(req)));
    if (m === 'DELETE') {
      await store.deleteCustom(cm[1]);
      return send(res, 200, { ok: true });
    }
  }
  return send(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    // Only answer to our own address: blocks DNS rebinding and other sites calling the API.
    if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) return send(res, 421, 'Misdirected request', 'text/plain');
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith('/api/')) {
      const origin = req.headers.origin;
      if ((origin && !ALLOWED_ORIGINS.has(origin)) || req.headers['x-portal'] !== '1') return send(res, 403, { error: 'forbidden' });
      return await handleApi(req, res, url);
    }
    if (req.method !== 'GET') return send(res, 405, 'Method not allowed', 'text/plain');
    return await serveStatic(res, url.pathname);
  } catch (e) {
    return send(res, e.status || 500, { error: String((e && e.message) || e) });
  }
});

for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.on(sig, () => {
    kube.stopAllForwards();
    process.exit(0);
  });
}
process.on('exit', () => kube.stopAllForwards());

server.listen(PORT, HOST, () => {
  console.log(`Container Portal listening on http://localhost:${PORT}`);
  kube.refresh().catch(() => {});
});
