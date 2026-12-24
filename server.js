// Wharfkey: one local page for your Podman, Docker and Kubernetes apps, with their addresses, ports
// and test logins, plus your own saved links. No dependencies. Listens on 127.0.0.1 only.
'use strict';

const http = require('node:http');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createApi } = require('./lib/api');
const { version } = require('./package.json');

const PORT = Number(process.env.PORTAL_PORT || 9000);
const HOST = '127.0.0.1';
const HOME = path.resolve(process.env.WHARFKEY_HOME || __dirname); // vault.json, settings.json, stacks, images
const PUBLIC_DIR = path.join(__dirname, 'public');
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const COOKIE = `wharfkey_${PORT}`;

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, ...HEADERS });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('That is too much data'), { status: 413 });
    chunks.push(c);
  }
  try {
    const value = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    /* reported below */
  }
  throw Object.assign(new Error('invalid JSON'), { status: 400 });
}

async function sendFile(res, pathname) {
  const file = path.normalize(path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname));
  const data = file.startsWith(PUBLIC_DIR + path.sep) && await fsp.readFile(file).catch(() => null);
  if (data) send(res, 200, data, TYPES[path.extname(file)] || 'application/octet-stream');
  else send(res, 404, 'Not found', 'text/plain');
}

const api = createApi({ home: HOME, port: PORT, version });

const server = http.createServer(async (req, res) => {
  try {
    // Only answer to our own address, and only to our own page: blocks other websites and DNS rebinding.
    const host = String(req.headers.host || '').toLowerCase();
    if (!HOSTS.has(host)) return send(res, 421, 'Misdirected request', 'text/plain');
    const url = new URL(req.url, `http://${host}`);
    if (!url.pathname.startsWith('/api/')) return req.method === 'GET' ? await sendFile(res, url.pathname) : send(res, 405, 'Method not allowed', 'text/plain');
    const { origin } = req.headers;
    if ((origin && !HOSTS.has(origin.replace(/^http:\/\//, ''))) || req.headers['x-portal'] !== '1') return send(res, 403, { error: 'forbidden' });

    const cookies = String(req.headers.cookie || '').split(/;\s*/);
    const answer = await api.handle(`${req.method} ${url.pathname}`, {
      query: url.searchParams,
      body: (limit) => readBody(req, limit),
      token: (cookies.find((c) => c.startsWith(`${COOKIE}=`)) || '').slice(COOKIE.length + 1),
      setSession: (token) => res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict${token ? '' : '; Max-Age=0'}`),
    });
    return answer === null ? send(res, 404, { error: 'not found' }) : send(res, 200, answer);
  } catch (e) {
    if (!e.status) console.error(new Date().toISOString(), req.method, req.url.split('?')[0], e);
    return send(res, e.status || 500, { error: String((e && e.message) || e) });
  }
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => process.exit(0));
process.on('exit', () => api.stop());

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use.` : e.message);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`Wharfkey is on http://localhost:${PORT}`);
  api.started();
});
