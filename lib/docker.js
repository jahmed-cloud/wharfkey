'use strict';
// Containers of one Docker engine, on this PC or on a server, through the Docker Engine API.

const { envMap, detectLogins, describePort } = require('./util');

// Docker sends stdout and stderr in 8-byte framed chunks unless the container has a terminal.
function demux(buf) {
  if (buf.length < 8 || buf[0] > 2 || buf[1] || buf[2] || buf[3]) return buf.toString('utf8');
  const parts = [];
  for (let i = 0; i + 8 <= buf.length;) {
    const size = buf.readUInt32BE(i + 4);
    parts.push(buf.subarray(i + 8, i + 8 + size));
    i += 8 + size;
  }
  return Buffer.concat(parts).toString('utf8');
}

// client: see client.js. conn: short name of the connection, also the start of every group key.
// server: host name of another machine, empty for this PC.
function createDocker({ client, conn = 'docker', place = 'Docker', server = '', endpoint = '' }) {
  const inspectCache = new Map(); // `${Id}:${State}` -> details
  let status = { at: 0, value: null };
  let runningIds = [];

  // Is an engine there, and is it really Docker? Podman can answer this API too.
  async function getStatus(force) {
    if (!force && status.value && Date.now() - status.at < 15000) return status.value;
    let value;
    try {
      const body = await client.json('GET', '/version', { timeout: server ? 12000 : 2500 });
      const name = (body.Platform && body.Platform.Name) || '';
      const isPodman = /podman/i.test((body.Components || []).map((c) => c.Name).join(' ') + name);
      value = { available: true, isPodman, version: body.Version || '', name: isPodman ? 'Podman' : name || 'Docker Engine', endpoint };
    } catch (e) {
      value = { available: false, reason: e.message, endpoint };
    }
    status = { at: Date.now(), value };
    return value;
  }

  async function inspect(id, state) {
    const key = `${id}:${state}`;
    if (inspectCache.has(key)) return inspectCache.get(key);
    const c = await client.json('GET', `/containers/${id}/json`);
    const started = c.State && c.State.StartedAt ? Date.parse(c.State.StartedAt) : 0;
    const info = {
      env: envMap(c.Config && c.Config.Env),
      health: c.State && c.State.Health ? c.State.Health.Status : '',
      startedAt: started > 0 ? Math.floor(started / 1000) : 0,
      exitCode: c.State ? c.State.ExitCode : 0,
      exposed: Object.keys((c.Config && c.Config.ExposedPorts) || {}),
    };
    forget(id);
    inspectCache.set(key, info);
    return info;
  }

  function forget(id) {
    for (const k of inspectCache.keys()) if (k.startsWith(`${id}:`)) inspectCache.delete(k);
  }

  async function normalize(r) {
    const name = ((r.Names && r.Names[0]) || r.Id.slice(0, 12)).replace(/^\//, '');
    const labels = r.Labels || {};
    const image = r.Image || '';
    const info = await inspect(r.Id, r.State).catch(() => ({ env: {}, health: '', startedAt: 0, exitCode: 0, exposed: [] }));
    const exit = /Exited \((\d+)\)/.exec(r.Status || '');
    const { logins, secrets } = detectLogins(info.env);

    const published = [];
    const seen = new Set();
    const publishedInside = new Set();
    for (const p of r.Ports || []) {
      const k = `${p.PublicPort}/${p.Type}`;
      if (!p.PublicPort || seen.has(k)) continue; // IPv4 and IPv6 entries for the same port
      seen.add(k);
      publishedInside.add(`${p.PrivatePort}/${p.Type}`);
      const port = describePort({ hostIp: p.IP, hostPort: p.PublicPort, containerPort: p.PrivatePort, protocol: p.Type, image, env: info.env, host: server || 'localhost' });
      if (server) {
        port.lanExposed = false; // being reachable from here is the point
        if (/^(127\.|::1)/.test(p.IP || '')) Object.assign(port, { url: '', connection: '', label: `port ${p.PublicPort}`, note: 'Only reachable on the server itself' });
      }
      published.push(port);
    }
    const internal = [...new Set([...info.exposed, ...(r.Ports || []).filter((p) => !p.PublicPort).map((p) => `${p.PrivatePort}/${p.Type}`)])].filter((k) => !publishedInside.has(k));

    let labelUrl = server ? '' : labels['portal.url'] || '';
    if (labelUrl && published[0]) labelUrl = labelUrl.replace('{port}', String(published[0].hostPort));
    const project = labels['com.docker.compose.project'] || labels['io.podman.compose.project'];
    const group = project || labels['portal.group'] || name;
    return {
      engine: 'docker', conn, place, id: r.Id, name, image, state: r.State,
      service: labels['com.docker.compose.service'] || labels['io.podman.compose.service'] || name,
      startedAt: info.startedAt, exitCode: exit ? Number(exit[1]) : info.exitCode || 0, health: info.health, pod: '',
      group: `${conn}:${group}`, groupLabel: group, groupKind: project ? 'compose' : labels['portal.group'] ? 'group' : 'single',
      workingDir: labels['com.docker.compose.project.working_dir'] || '',
      configFiles: labels['com.docker.compose.project.config_files'] || '',
      dependsOn: String(labels['com.docker.compose.depends_on'] || '').split(',').map((s) => s.split(':')[0]).filter(Boolean),
      labelUrl, published, internal, logins, secrets,
    };
  }

  async function list() {
    const st = await getStatus();
    if (!st.available) return { ok: false, status: st, items: [] };
    if (!server && st.isPodman) return { ok: true, status: st, items: [] }; // the same containers as Podman's
    let rows;
    try {
      rows = await client.json('GET', '/containers/json?all=1', { timeout: server ? 20000 : 10000 });
    } catch (e) {
      status = { at: Date.now(), value: { available: false, reason: e.message, endpoint } };
      return { ok: false, status: status.value, items: [] };
    }
    const live = new Set(rows.map((r) => r.Id));
    runningIds = rows.filter((r) => r.State === 'running').map((r) => r.Id);
    for (const k of inspectCache.keys()) if (!live.has(k.split(':')[0])) inspectCache.delete(k);
    return { ok: true, status: st, items: await Promise.all(rows.map(normalize)) };
  }

  async function itemAction(id, action) {
    await client.raw('POST', `/containers/${id}/${action}${action === 'start' ? '' : '?t=10'}`, { timeout: 120000 }); // 304: already so
    forget(id);
  }

  // Compose projects: start services after the ones they depend on, stop in reverse order.
  async function groupAction(members, action) {
    const byService = new Map(members.map((m) => [m.service, m]));
    const ordered = [];
    const visiting = new Set();
    const visit = (m) => {
      if (visiting.has(m)) return;
      visiting.add(m);
      for (const dep of m.dependsOn || []) if (byService.has(dep)) visit(byService.get(dep));
      ordered.push(m);
    };
    members.forEach(visit);
    const errors = [];
    for (const m of action === 'stop' ? ordered.reverse() : ordered) {
      await itemAction(m.id, action).catch((e) => errors.push(`${m.service}: ${e.message}`));
    }
    if (errors.length) throw new Error(errors.join('\n'));
  }

  const logs = async (id, tail) => demux(await client.raw('GET', `/containers/${id}/logs?stdout=1&stderr=1&tail=${tail}`, { timeout: 20000 }));

  async function stats() {
    const st = await getStatus();
    if (!st.available || (!server && st.isPodman)) return [];
    const rows = await Promise.all(runningIds.map((id) => client.json('GET', `/containers/${id}/stats?stream=false&one-shot=true`, { timeout: 5000 }).then((s) => {
      const cache = (s.memory_stats && s.memory_stats.stats && s.memory_stats.stats.inactive_file) || 0;
      return { id, cpu: s.cpu_stats.cpu_usage.total_usage / 1e9, memory: Math.max(0, ((s.memory_stats && s.memory_stats.usage) || 0) - cache) };
    }).catch(() => null))); // stopped in the meantime
    return rows.filter(Boolean);
  }

  return { list, itemAction, groupAction, logs, stats, getStatus };
}

module.exports = { createDocker, demux };
