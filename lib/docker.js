'use strict';
// Docker: containers through the Docker Engine API (no docker CLI needed).
// Windows: Docker Desktop / Rancher Desktop listen on \\.\pipe\docker_engine. DOCKER_HOST is honoured
// (npipe://, unix://, tcp:// without TLS). PORTAL_DOCKER_HOST overrides both.

const http = require('node:http');
const { envMap, detectLogins, describePort } = require('./util');

function parseHost(raw) {
  const value = raw || (process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock');
  if (value.startsWith('npipe://')) return { socketPath: value.slice('npipe://'.length).replace(/\//g, '\\'), label: value };
  if (value.startsWith('unix://')) return { socketPath: value.slice('unix://'.length), label: value };
  if (value.startsWith('tcp://') || value.startsWith('http://')) {
    const u = new URL(value.replace(/^tcp:/, 'http:'));
    return { host: u.hostname, port: Number(u.port || 2375), label: value };
  }
  return { socketPath: value, label: value };
}

function createDocker({ host = process.env.PORTAL_DOCKER_HOST || process.env.DOCKER_HOST } = {}) {
  const target = parseHost(host);
  const inspectCache = new Map(); // `${Id}:${State}` -> details
  let status = { at: 0, value: null };
  let runningIds = [];

  function request(method, path, { timeout = 10000 } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        ...(target.socketPath ? { socketPath: target.socketPath } : { host: target.host, port: target.port }),
        path,
        method,
        headers: { Host: 'docker', 'Content-Length': 0 },
        timeout,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('timeout', () => req.destroy(Object.assign(new Error('Docker did not answer in time'), { code: 'ETIMEDOUT' })));
      req.on('error', reject);
      req.end();
    });
  }

  async function json(method, path, opts) {
    const r = await request(method, path, opts);
    let body = null;
    try {
      body = r.body.length ? JSON.parse(r.body.toString('utf8')) : null;
    } catch {
      body = null;
    }
    if (r.status >= 400) throw new Error((body && body.message) || `Docker API ${r.status}`);
    return { status: r.status, body };
  }

  // Is a Docker engine there, and is it really Docker (Podman can also serve this API)?
  async function getStatus(force) {
    if (!force && status.value && Date.now() - status.at < 15000) return status.value;
    let value;
    try {
      const { body } = await json('GET', '/version', { timeout: 2500 });
      const components = (body.Components || []).map((c) => c.Name).join(' ');
      const isPodman = /podman/i.test(components) || /podman/i.test((body.Platform && body.Platform.Name) || '');
      value = { available: true, isPodman, version: body.Version || '', name: (body.Platform && body.Platform.Name) || 'Docker Engine', endpoint: target.label };
    } catch (e) {
      const notThere = ['ENOENT', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT'].includes(e.code);
      value = { available: false, reason: notThere ? 'not running or not installed' : e.message, endpoint: target.label };
    }
    status = { at: Date.now(), value };
    return value;
  }

  async function inspect(id, state) {
    const key = `${id}:${state}`;
    if (inspectCache.has(key)) return inspectCache.get(key);
    const { body: c } = await json('GET', `/containers/${id}/json`);
    const started = c.State && c.State.StartedAt ? Date.parse(c.State.StartedAt) : 0;
    const info = {
      env: envMap(c.Config && c.Config.Env),
      health: c.State && c.State.Health ? c.State.Health.Status : '',
      startedAt: started > 0 ? Math.floor(started / 1000) : 0,
      exitCode: c.State ? c.State.ExitCode : 0,
      exposed: Object.keys((c.Config && c.Config.ExposedPorts) || {}),
    };
    for (const k of inspectCache.keys()) if (k.startsWith(`${id}:`)) inspectCache.delete(k);
    inspectCache.set(key, info);
    return info;
  }

  async function list() {
    const st = await getStatus();
    if (!st.available) return { ok: false, installed: false, status: st, items: [] };
    if (st.isPodman) return { ok: true, installed: true, status: st, items: [] }; // same containers as Podman
    const { body: rows } = await json('GET', '/containers/json?all=1');
    const live = new Set(rows.map((r) => r.Id));
    runningIds = rows.filter((r) => r.State === 'running').map((r) => r.Id);
    for (const k of inspectCache.keys()) if (!live.has(k.split(':')[0])) inspectCache.delete(k);

    const items = [];
    for (const r of rows) {
      const name = ((r.Names && r.Names[0]) || r.Id.slice(0, 12)).replace(/^\//, '');
      const labels = r.Labels || {};
      const image = r.Image || '';
      let info;
      try {
        info = await inspect(r.Id, r.State);
      } catch {
        info = { env: {}, health: '', startedAt: 0, exitCode: 0, exposed: [] };
      }
      const exit = /Exited \((\d+)\)/.exec(r.Status || '');
      const { logins, secrets } = detectLogins(info.env);

      const published = [];
      const seen = new Set();
      const publishedContainerPorts = new Set();
      for (const p of r.Ports || []) {
        if (!p.PublicPort) continue;
        const k = `${p.PublicPort}/${p.Type}`;
        if (seen.has(k)) continue; // IPv4 and IPv6 entries for the same port
        seen.add(k);
        publishedContainerPorts.add(`${p.PrivatePort}/${p.Type}`);
        published.push(describePort({ hostIp: p.IP, hostPort: p.PublicPort, containerPort: p.PrivatePort, protocol: p.Type, image, env: info.env }));
      }
      const internal = [...new Set([
        ...info.exposed,
        ...(r.Ports || []).filter((p) => !p.PublicPort).map((p) => `${p.PrivatePort}/${p.Type}`),
      ])].filter((k) => !publishedContainerPorts.has(k));

      let labelUrl = labels['portal.url'] || '';
      if (labelUrl && published[0]) labelUrl = labelUrl.replace('{port}', String(published[0].hostPort));

      const project = labels['com.docker.compose.project'];
      const groupName = project || labels['portal.group'] || name;
      items.push({
        engine: 'docker',
        id: r.Id,
        name,
        service: labels['com.docker.compose.service'] || name,
        image,
        state: r.State,
        startedAt: info.startedAt,
        exitCode: exit ? Number(exit[1]) : info.exitCode || 0,
        health: info.health,
        pod: '',
        group: `docker:${groupName}`,
        groupLabel: groupName,
        groupKind: project ? 'compose' : labels['portal.group'] ? 'group' : 'single',
        workingDir: labels['com.docker.compose.project.working_dir'] || '',
        dependsOn: String(labels['com.docker.compose.depends_on'] || '').split(',').map((s) => s.split(':')[0]).filter(Boolean),
        labelUrl,
        published,
        internal,
        logins,
        secrets,
      });
    }
    return { ok: true, installed: true, status: st, items };
  }

  async function itemAction(id, action) {
    const path = action === 'start' ? `/containers/${id}/start` : `/containers/${id}/${action}?t=10`;
    await json('POST', path, { timeout: 120000 }); // 204 done, 304 already in that state
    for (const k of inspectCache.keys()) if (k.startsWith(`${id}:`)) inspectCache.delete(k);
  }

  // Compose projects: start services after the ones they depend on, stop in reverse order.
  async function groupAction(members, action) {
    const byService = new Map(members.map((m) => [m.service, m]));
    const ordered = [];
    const visiting = new Set();
    const visit = (m) => {
      if (ordered.includes(m) || visiting.has(m)) return;
      visiting.add(m);
      for (const dep of m.dependsOn || []) if (byService.has(dep)) visit(byService.get(dep));
      ordered.push(m);
    };
    members.forEach(visit);
    const sequence = action === 'stop' ? ordered.reverse() : ordered;
    const errors = [];
    for (const m of sequence) {
      try {
        await itemAction(m.id, action);
      } catch (e) {
        errors.push(`${m.service}: ${e.message}`);
      }
    }
    if (errors.length) throw new Error(errors.join('\n'));
  }

  // Docker multiplexes stdout/stderr in 8-byte framed chunks unless the container has a TTY.
  function demux(buf) {
    if (buf.length < 8 || buf[0] > 2 || buf[1] || buf[2] || buf[3]) return buf.toString('utf8');
    let out = '';
    let i = 0;
    while (i + 8 <= buf.length) {
      const size = buf.readUInt32BE(i + 4);
      out += buf.slice(i + 8, i + 8 + size).toString('utf8');
      i += 8 + size;
    }
    return out;
  }

  async function logs(id, tail) {
    const r = await request('GET', `/containers/${id}/logs?stdout=1&stderr=1&tail=${tail}`, { timeout: 20000 });
    if (r.status >= 400) return r.body.toString('utf8');
    return demux(r.body);
  }

  async function stats() {
    const st = await getStatus();
    if (!st.available || st.isPodman) return [];
    const rows = await Promise.all(runningIds.map(async (id) => {
      try {
        const { body: s } = await json('GET', `/containers/${id}/stats?stream=false&one-shot=true`, { timeout: 5000 });
        const cache = (s.memory_stats && s.memory_stats.stats && s.memory_stats.stats.inactive_file) || 0;
        return { id, cpu: s.cpu_stats.cpu_usage.total_usage / 1e9, memory: Math.max(0, ((s.memory_stats && s.memory_stats.usage) || 0) - cache) };
      } catch {
        return null; // stopped in the meantime
      }
    }));
    return rows.filter(Boolean);
  }

  return { list, itemAction, groupAction, logs, stats, getStatus, endpoint: target.label };
}

module.exports = { createDocker, parseHost };
