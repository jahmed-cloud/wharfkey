'use strict';
// Speaks the Docker Engine API to one engine: over a local pipe or socket, plain TCP, TLS, or SSH.
// SSH runs "docker system dial-stdio" on the server, so nothing has to be opened there.

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { Duplex } = require('node:stream');
const { spawn } = require('node:child_process');

const DIAL = 'command -v docker >/dev/null 2>&1 && exec docker system dial-stdio; exec podman system dial-stdio';

// Options shared by every ssh call. BatchMode: never wait for a password nobody can type.
function sshArgs(server) {
  return ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15',
    ...(server.port ? ['-p', String(server.port)] : []), ...(server.keyFile ? ['-i', server.keyFile] : []),
    '--', server.user ? `${server.user}@${server.host}` : server.host];
}

function targetOf(server) {
  if (server.type === 'ssh') return { cmd: 'ssh', args: [...sshArgs(server), DIAL] };
  if (server.type === 'tls') return { host: server.host, port: server.port || 2376, tls: true, certDir: server.certDir || '' };
  return { host: server.host, port: server.port || 2375 };
}

// "npipe:////./pipe/docker_engine", "unix:///run/x.sock", "tcp://host:2375"
function parseHost(value) {
  if (value.startsWith('npipe://')) return { socketPath: value.slice('npipe://'.length).replace(/\//g, '\\') };
  if (value.startsWith('unix://')) return { socketPath: value.slice('unix://'.length) };
  if (/^(tcp|http):\/\//.test(value)) {
    const u = new URL(value.replace(/^tcp:/, 'http:'));
    return { host: u.hostname, port: Number(u.port || 2375) };
  }
  return { socketPath: value };
}

// A program's input and output, dressed up as the network socket that node:http expects.
function commandSocket({ cmd, args }, onExit) {
  const child = spawn(cmd, args, { windowsHide: true });
  let said = '';
  child.stderr.on('data', (d) => { said = (said + d).slice(-2000); });
  child.stdin.on('error', () => {});
  const socket = Duplex.from({ writable: child.stdin, readable: child.stdout });
  for (const name of ['setTimeout', 'setNoDelay', 'setKeepAlive', 'ref', 'unref']) socket[name] = () => socket;
  let ended = false;
  const end = (message) => {
    if (ended) return; // the first reason is the real one
    ended = true;
    onExit(message);
    socket.destroy(new Error(message));
  };
  child.on('error', (e) => end(e.code === 'ENOENT' ? `${cmd} is not installed on this PC` : e.message));
  child.on('close', () => end(said.trim() || 'The connection was closed'));
  socket.on('error', () => {});
  socket.on('close', () => child.kill());
  return socket;
}

function friendly(error, target) {
  const text = error.message || String(error);
  const who = target.host || (target.cmd ? 'The server' : 'The engine');
  if (/host key verification failed/i.test(text)) return 'This PC does not know that server yet. Run the ssh command once in a terminal and confirm the server, then try again.';
  if (/permission denied/i.test(text)) return /docker|podman|\.sock/i.test(text) ? 'Signed in, but that user may not use Docker on the server. Add the user to the docker group there.' : 'The server refused the SSH key. Check the user name, and that your public key is on the server.';
  if (/could not resolve|ENOTFOUND|EAI_AGAIN/i.test(text) || ['ENOTFOUND', 'EAI_AGAIN'].includes(error.code)) return `No server called ${target.host || 'that'} was found on the network.`;
  if (error.code === 'ENOENT') return 'Not running or not installed.';
  if (error.code === 'ECONNREFUSED' || /connection refused/i.test(text)) return `${who} refused the connection. Check that Docker listens on that port.`;
  if (['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error.code) || /timed out|no route to host/i.test(text)) return `${who} did not answer in time.`;
  return text;
}

function createClient(targetOrResolver) {
  let target = typeof targetOrResolver === 'function' ? null : targetOrResolver;
  let agent = null;
  let lastExit = '';

  async function ready() {
    if (!target) target = await targetOrResolver();
    if (agent) return;
    // Local pipes are not reused: Podman's goes dead after a few idle seconds without telling, and
    // opening a new one takes a millisecond.
    const keep = { keepAlive: !target.socketPath, maxSockets: 8, maxFreeSockets: 2 };
    if (target.tls) {
      const read = (f) => fs.readFileSync(path.join(target.certDir, f));
      agent = new https.Agent({ ...keep, ...(target.certDir ? { ca: read('ca.pem'), cert: read('cert.pem'), key: read('key.pem') } : {}) });
    } else {
      agent = new http.Agent(keep);
      if (target.cmd) agent.createConnection = () => commandSocket(target, (said) => { lastExit = said; });
    }
  }

  // Resolves with the response stream. "timeout" covers the wait for the answer to begin.
  async function open(method, url, { body, headers = {}, timeout = 10000, signal } = {}) {
    try {
      await ready();
    } catch (e) {
      throw Object.assign(new Error(friendly(e, target || {})), { offline: true });
    }
    return new Promise((resolve, reject) => {
      const isStream = body && typeof body.pipe === 'function';
      const data = body && !isStream ? Buffer.from(JSON.stringify(body)) : null;
      const req = (target.tls ? https : http).request({
        agent, method, path: url, signal,
        ...(target.socketPath ? { socketPath: target.socketPath } : { host: target.host || 'docker', port: target.port || 80 }),
        headers: { ...(target.host ? {} : { Host: 'docker' }), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : isStream || method === 'GET' ? {} : { 'Content-Length': 0 }), ...headers },
      });
      const timer = timeout && setTimeout(() => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), timeout);
      req.on('response', (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      req.on('error', (e) => {
        clearTimeout(timer);
        if (signal && signal.aborted) return reject(new Error('Cancelled'));
        // A program that gave up explains itself on stderr a moment later.
        const report = () => reject(Object.assign(new Error(friendly(target.cmd && e.code !== 'ETIMEDOUT' && lastExit ? new Error(lastExit) : e, target)), { offline: true, code: e.code }));
        return target.cmd ? setTimeout(report, 250) : report();
      });
      if (isStream) body.on('error', (e) => req.destroy(e)).pipe(req);
      else req.end(data || undefined);
    });
  }

  async function text(res, max = 64 * 1024 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const c of res) {
      size += c.length;
      if (size > max) break;
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }

  async function fail(res) {
    const body = (await text(res, 65536)).toString('utf8');
    let message = body.trim();
    try {
      const j = JSON.parse(body);
      message = j.message || j.cause || message;
    } catch {
      /* plain text */
    }
    throw Object.assign(new Error(message || `The engine answered with error ${res.statusCode}`), { status: res.statusCode === 404 ? 404 : 502, engineStatus: res.statusCode });
  }

  async function raw(method, url, opts) {
    const res = await open(method, url, opts);
    if (res.statusCode >= 400) await fail(res);
    return text(res);
  }

  async function json(method, url, opts) {
    const body = await raw(method, url, opts);
    return body.length ? JSON.parse(body.toString('utf8')) : null;
  }

  // For answers that keep coming, such as a download: the caller reads the stream.
  async function stream(method, url, opts) {
    const res = await open(method, url, { timeout: 60000, ...opts });
    if (res.statusCode >= 400) await fail(res);
    return res;
  }

  function close() {
    if (agent) agent.destroy();
    agent = null;
  }

  return { raw, json, stream, close };
}

module.exports = { createClient, targetOf, parseHost, sshArgs, friendly };
