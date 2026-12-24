'use strict';
// All engines Wharfkey can manage: Podman and Docker on this PC, and Docker on other servers.

const fs = require('node:fs');
const path = require('node:path');
const { run } = require('./util');
const { createClient, targetOf, parseHost, sshArgs } = require('./client');
const { createDocker } = require('./docker');
const { createManager } = require('./manage');

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;
const USER = /^[a-z_][a-z0-9_.-]{0,63}$/i;

function cleanServer(body) {
  const text = (k) => (typeof body[k] === 'string' ? body[k].trim() : '');
  const type = ['ssh', 'tls', 'tcp'].includes(body.type) ? body.type : 'ssh';
  const host = text('host');
  if (!HOST.test(host)) throw bad('Enter the name or IP address of the server, for example 192.168.1.20');
  const user = type === 'ssh' ? text('user') : '';
  if (user && !USER.test(user)) throw bad('That user name is not valid');
  const port = Number(body.port) || 0;
  if (port < 0 || port > 65535 || !Number.isInteger(port)) throw bad('Enter a port between 1 and 65535');
  const keyFile = type === 'ssh' ? text('keyFile') : '';
  if (keyFile && !(path.isAbsolute(keyFile) && fs.existsSync(keyFile))) throw bad('The SSH key file was not found on this PC');
  const certDir = type === 'tls' ? text('certDir') : '';
  if (certDir && !['ca.pem', 'cert.pem', 'key.pem'].every((f) => fs.existsSync(path.join(certDir, f)))) throw bad('That folder must contain ca.pem, cert.pem and key.pem');
  return { name: (text('name') || host).slice(0, 60), type, host, port, user, keyFile, certDir };
}

// Where Podman's Docker-compatible connection is on this PC.
async function podmanTarget({ exec = run } = {}) {
  if (process.env.PORTAL_PODMAN_HOST) return parseHost(process.env.PORTAL_PODMAN_HOST);
  if (process.platform === 'linux') {
    const r = await exec('podman', ['info', '--format', '{{.Host.RemoteSocket.Path}}'], { timeout: 15000 });
    return parseHost(r.out.trim() || `unix:///run/user/${process.getuid()}/podman/podman.sock`);
  }
  const r = await exec('podman', ['machine', 'inspect'], { timeout: 15000 });
  const info = ((JSON.parse(r.out || '[]')[0] || {}).ConnectionInfo) || {};
  const found = (process.platform === 'win32' ? info.PodmanPipe : info.PodmanSocket) || {};
  if (!found.Path) throw new Error('Podman is not running');
  return { socketPath: found.Path };
}

function createConnections({ store }) {
  const known = new Map(); // conn -> connection
  const local = process.env.PORTAL_DOCKER_HOST || process.env.DOCKER_HOST || (process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock');

  const podmanClient = createClient(() => podmanTarget());
  known.set('podman', { conn: 'podman', name: 'Podman', kind: 'podman', client: podmanClient, manage: createManager({ client: podmanClient, windowsPaths: process.platform === 'win32' }) });
  const dockerClient = createClient(parseHost(local));
  const docker = createDocker({ client: dockerClient, endpoint: local });
  known.set('docker', { conn: 'docker', name: 'Docker', kind: 'docker', client: dockerClient, docker, manage: createManager({ client: dockerClient }) });

  function open(server) {
    const client = createClient(targetOf(server));
    const conn = `srv-${server.id}`;
    const c = {
      conn, name: server.name, kind: 'server', server, client, manage: createManager({ client }),
      docker: createDocker({ client, conn, place: server.name, server: server.host, endpoint: `${server.type}://${server.host}` }),
      last: { ok: false, status: { available: false, reason: 'Connecting…', pending: true }, items: [] }, busy: false, at: 0,
    };
    known.set(conn, c);
    return c;
  }
  store.settings.servers.forEach(open);

  // Servers are read in the background, so a slow or switched-off one never holds up this PC's apps.
  async function refresh(c) {
    if (c.busy) return;
    c.busy = true;
    try {
      c.last = await c.docker.list();
    } catch (e) {
      c.last = { ok: false, status: { available: false, reason: e.message }, items: [] };
    } finally {
      c.busy = false;
      c.at = Date.now();
    }
  }
  const servers = () => [...known.values()].filter((c) => c.kind === 'server');

  return {
    docker,
    servers,
    get(conn) {
      const c = known.get(conn);
      if (!c) throw Object.assign(new Error('That connection no longer exists'), { status: 404 });
      return c;
    },
    snapshot() {
      return servers().map((c) => {
        if (Date.now() - c.at > (c.last.ok ? 4000 : 20000)) refresh(c);
        return { conn: c.conn, ...c.server, ok: c.last.ok, status: c.last.status, items: c.last.items };
      });
    },
    refresh: (conn) => refresh(known.get(conn)),
    async add(body) {
      const server = await store.addServer(cleanServer(body));
      const c = open(server);
      await refresh(c);
      return { ...server, conn: c.conn, ok: c.last.ok, status: c.last.status };
    },
    async remove(conn) {
      const c = this.get(conn);
      if (c.kind !== 'server') throw bad('That is not a server');
      known.delete(conn);
      c.client.close();
      await store.removeServer(c.server.id);
    },
    // Tries the details without saving them.
    async test(body) {
      const server = cleanServer(body);
      const client = createClient(targetOf(server));
      try {
        const v = await client.json('GET', '/version', { timeout: 15000 });
        return { version: v.Version || '', os: v.Os || '', arch: v.Arch || '' };
      } finally {
        client.close();
      }
    },
    closeAll() {
      for (const c of known.values()) c.client.close();
    },
  };
}

module.exports = { createConnections, cleanServer, sshArgs };
