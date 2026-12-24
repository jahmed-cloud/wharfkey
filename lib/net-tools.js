'use strict';
// Is a local page answering, is a port free, and which port is free next.

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { run } = require('./util');

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

function isLocalUrl(url) {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOCAL.has(u.hostname);
  } catch {
    return false;
  }
}

// Any HTTP answer counts, even an error page: it means the app is up. Only asks this PC and the
// servers you added.
function answers(url, { timeout = 1500, allowed = isLocalUrl } = {}) {
  return new Promise((resolve) => {
    if (!allowed(url)) return resolve(false);
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.request(url, { method: 'HEAD', timeout, rejectUnauthorized: false }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(false));
    req.end();
  });
}

// Remembers answers and re-checks in the background, so reading the state never waits for a slow app.
function createReach({ allowed = isLocalUrl, check = (url) => answers(url, { allowed }), now = Date.now } = {}) {
  const known = new Map(); // key -> { up, at, busy }
  return function reach(url, version = '') {
    if (!allowed(url)) return '';
    const key = `${url}#${version}`;
    const k = known.get(key) || { up: null, at: 0, busy: false };
    known.set(key, k);
    const maxAge = k.up ? 60000 : 4000;
    if (!k.busy && now() - k.at > maxAge) {
      k.busy = true;
      check(url).then((up) => Object.assign(k, { up, at: now(), busy: false }));
    }
    if (known.size > 500) known.delete(known.keys().next().value);
    return k.up === null ? '' : k.up ? 'up' : 'down';
  };
}

// Everything that listens: { address, port, pid }. The "foreign" column is used to tell, because the
// state column is translated on non-English Windows.
async function listeningSockets({ exec = run } = {}) {
  const windows = process.platform === 'win32';
  const r = await exec(windows ? 'netstat.exe' : 'netstat', [windows ? '-ano' : '-an'], { timeout: 15000 });
  return r.out.split(/\r?\n/).map((line) => {
    const m = line.match(/^\s*tcp\S*\s+(?:\d+\s+\d+\s+)?(\S+)[:.](\d+)\s+(?:0\.0\.0\.0|\[?::\]?|\*)[:.](?:0|\*)\s+\S+\s*(\d*)\s*$/i);
    return m && { address: m[1].replace(/^\[|\]$/g, ''), port: Number(m[2]), pid: Number(m[3] || 0) };
  }).filter(Boolean);
}

const listeningPorts = async (opts) => new Set((await listeningSockets(opts)).map((s) => s.port));

// Only ever binds to 127.0.0.1, so Windows Firewall never asks about it.
function bindError(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (e) => resolve(e.code || 'error'));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => srv.close(() => resolve('')));
  });
}

// claims: Map port -> names of containers that publish it, running or not.
async function checkPort(port, claims, { listening = listeningPorts, bind = bindError } = {}) {
  const used = await listening();
  const claimedBy = claims.get(port) || [];
  let status = 'free';
  if (used.has(port)) status = 'used';
  else {
    const err = await bind(port);
    if (err === 'EACCES') status = 'reserved';
    else if (err) status = 'used';
    else if (claimedBy.length) status = 'claimed';
  }
  let next = 0;
  for (let p = port + 1; p <= Math.min(port + 500, 65535) && !next; p++) {
    if (!used.has(p) && !claims.has(p) && !(await bind(p))) next = p;
  }
  return { port, status, claimedBy, next };
}

module.exports = { isLocalUrl, answers, createReach, listeningSockets, listeningPorts, checkPort };
