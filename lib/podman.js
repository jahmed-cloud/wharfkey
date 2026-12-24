'use strict';
// Podman: containers through the podman CLI (the Podman machine on Windows).

const { run, cleanErr, envMap, detectLogins, describePort } = require('./util');
const { durationSeconds, sizeBytes } = require('./stats');

function createPodman({ exec = run } = {}) {
  const podman = (args, opts) => exec('podman', args, opts);
  const inspectCache = new Map(); // container Id -> { env, health }
  let installed = true;

  async function machineState() {
    const r = await podman(['machine', 'list', '--format', 'json'], { timeout: 20000 });
    if (r.notFound) return { name: '', state: 'not installed' };
    if (r.code !== 0) return { name: '', state: 'unknown', error: cleanErr(r.err) };
    try {
      const list = JSON.parse(r.out) || [];
      const m = list.find((x) => x.Default) || list[0];
      if (!m) return { name: '', state: 'not created' };
      return { name: m.Name || '', state: m.Starting ? 'starting' : m.Running ? 'running' : 'stopped' };
    } catch {
      return { name: '', state: 'unknown' };
    }
  }

  // 'restart' fixes a machine that says "running" but refuses connections (common after sleep).
  async function machineAction(action) {
    for (const step of action === 'restart' ? ['stop', 'start'] : [action]) {
      const r = await podman(['machine', step], { timeout: 300000 });
      if (r.code !== 0 && !/already running|already stopped|not running/i.test(r.both)) throw new Error(cleanErr(r.err) || `podman machine ${step} failed`);
    }
    inspectCache.clear();
  }

  async function list() {
    const ps = await podman(['ps', '-a', '--format', 'json'], { timeout: 30000 });
    if (ps.notFound) {
      installed = false;
      return { ok: false, installed: false, error: 'podman is not installed', machine: { state: 'not installed' }, items: [] };
    }
    installed = true;
    if (ps.code !== 0) return { ok: false, installed: true, error: cleanErr(ps.err) || 'podman ps failed', machine: await machineState(), items: [] };
    let rows;
    try {
      rows = JSON.parse(ps.out || '[]').filter((r) => !r.IsInfra);
    } catch {
      return { ok: false, installed: true, error: 'Could not read podman output', machine: await machineState(), items: [] };
    }

    const missing = rows.filter((r) => !inspectCache.has(r.Id)).map((r) => r.Id);
    if (missing.length) {
      const ins = await podman(['inspect', '--format', 'json', ...missing], { timeout: 30000 });
      if (ins.code === 0) {
        for (const c of JSON.parse(ins.out || '[]')) {
          inspectCache.set(c.Id, {
            env: envMap(c.Config && c.Config.Env),
            health: c.State && c.State.Health ? c.State.Health.Status : '',
          });
        }
      }
    }
    const live = new Set(rows.map((r) => r.Id));
    for (const id of inspectCache.keys()) if (!live.has(id)) inspectCache.delete(id);

    const items = rows.map((r) => {
      const name = (r.Names && r.Names[0]) || r.Id.slice(0, 12);
      const labels = r.Labels || {};
      const info = inspectCache.get(r.Id) || { env: {} };
      const env = info.env;
      const image = r.Image || '';
      const { logins, secrets } = detectLogins(env);

      const published = [];
      const publishedContainerPorts = new Set();
      for (const p of r.Ports || []) {
        for (let i = 0; i < (p.range || 1); i++) {
          if (!p.host_port) continue;
          publishedContainerPorts.add(`${p.container_port + i}/${p.protocol}`);
          published.push(describePort({ hostIp: p.host_ip, hostPort: p.host_port + i, containerPort: p.container_port + i, protocol: p.protocol, image, env }));
        }
      }
      const internal = [];
      for (const [port, protos] of Object.entries(r.ExposedPorts || {})) {
        for (const proto of protos) if (!publishedContainerPorts.has(`${port}/${proto}`)) internal.push(`${port}/${proto}`);
      }

      let labelUrl = labels['portal.url'] || '';
      if (labelUrl && published[0]) labelUrl = labelUrl.replace('{port}', String(published[0].hostPort));

      const project = labels['com.docker.compose.project'] || labels['io.podman.compose.project'];
      const groupName = project || labels['portal.group'] || name;
      return {
        engine: 'podman',
        conn: 'podman',
        place: 'Podman',
        id: r.Id,
        name,
        service: labels['com.docker.compose.service'] || labels['io.podman.compose.service'] || name,
        image,
        state: r.State,
        startedAt: r.StartedAt || 0,
        exitCode: r.ExitCode,
        health: info.health || '',
        pod: r.PodName || '',
        group: groupName, // kept without a prefix so earlier saved logins still match
        groupLabel: groupName,
        groupKind: project ? 'compose' : labels['portal.group'] ? 'group' : 'single',
        workingDir: labels['com.docker.compose.project.working_dir'] || '',
        configFiles: labels['com.docker.compose.project.config_files'] || '',
        labelUrl,
        published,
        internal,
        logins,
        secrets,
      };
    });
    return { ok: true, installed: true, items };
  }

  async function itemAction(name, action) {
    const args = action === 'stop' ? ['stop', '-t', '10', name] : [action, name];
    const r = await podman(args, { timeout: 180000 });
    if (r.code !== 0) throw new Error(cleanErr(r.err) || `podman ${action} failed`);
  }

  // A compose project lives in one pod: let podman start it in dependency order.
  async function groupAction(members, action) {
    const pods = new Set(members.map((c) => c.pod));
    const t = action === 'stop' ? ['-t', '10'] : [];
    const args = pods.size === 1 && members[0].pod
      ? ['pod', action, ...t, members[0].pod]
      : [action, ...t, ...members.map((c) => c.name)];
    const r = await podman(args, { timeout: 300000 });
    if (r.code !== 0) throw new Error(cleanErr(r.err) || `podman ${action} failed`);
  }

  async function logs(name, tail) {
    const r = await podman(['logs', '--tail', String(tail), name], { timeout: 30000 });
    return r.both || cleanErr(r.err);
  }

  async function stats() {
    const r = await podman(['stats', '--no-stream', '--format', 'json'], { timeout: 15000 });
    if (r.code !== 0) return [];
    return (JSON.parse(r.out || '[]') || []).map((s) => ({
      id: s.id,
      cpu: durationSeconds(s.cpu_time),
      memory: sizeBytes(String(s.mem_usage || '').split('/')[0]),
    }));
  }

  return { list, itemAction, groupAction, logs, stats, machineState, machineAction, get installed() { return installed; } };
}

module.exports = { createPodman };
