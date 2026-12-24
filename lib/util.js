'use strict';
// Shared helpers: running programs, reading container settings, ports.

const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');

// Run a program without a shell, so names and arguments are never interpreted as commands.
function run(cmd, args, { timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let both = '';
    let settled = false;
    let child;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch (e) {
      return resolve({ code: -1, out, err: String(e.message || e), both, notFound: e.code === 'ENOENT' });
    }
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: -1, out, err: err || `${cmd} timed out`, both, timedOut: true });
    }, timeout);
    child.stdout.on('data', (d) => { out += d; both += d; });
    child.stderr.on('data', (d) => { err += d; both += d; });
    child.on('error', (e) => finish({ code: -1, out, err: String(e.message || e), both, notFound: e.code === 'ENOENT' }));
    child.on('close', (code) => finish({ code, out, err, both }));
  });
}

function cleanErr(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/Executing external compose provider/.test(l))
    .join('\n')
    .trim();
}

// After installing a tool, the portal's PATH is stale until it restarts. Re-read it from the registry.
let pathRefreshedAt = 0;
function refreshPathFromRegistry() {
  if (process.platform !== 'win32' || Date.now() - pathRefreshedAt < 60000) return false;
  pathRefreshedAt = Date.now();
  const read = (key) => {
    try {
      const out = execFileSync('reg.exe', ['query', key, '/v', 'Path'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      const m = out.match(/Path\s+REG_(?:EXPAND_)?SZ\s+(.*)/i);
      return m ? m[1].trim() : '';
    } catch {
      return '';
    }
  };
  const expand = (s) => s.replace(/%([^%]+)%/g, (all, name) => process.env[name] ?? all);
  const machine = read('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment');
  const user = read('HKCU\\Environment');
  const merged = [machine, user].filter(Boolean).map(expand).join(';');
  if (!merged) return false;
  const seen = new Set();
  const parts = [...merged.split(';'), ...String(process.env.PATH || '').split(';')].filter((p) => {
    const k = p.trim().toLowerCase();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  process.env.PATH = parts.join(';');
  return true;
}

// ---------------------------------------------------------------------------------------------
// Container settings -> logins, connection strings

const NON_HTTP_PORTS = new Map([
  [5432, 'postgres'], [3306, 'mysql'], [1433, 'mssql'], [1521, 'oracle'], [26257, 'cockroach'],
  [27017, 'mongodb'], [6379, 'redis'], [6380, 'redis'], [11211, 'memcached'], [5672, 'amqp'],
  [9092, 'kafka'], [2181, 'zookeeper'], [9042, 'cassandra'], [1025, 'smtp'], [25, 'smtp'],
  [587, 'smtp'], [1110, 'pop3'], [143, 'imap'], [22, 'ssh'], [21, 'ftp'], [4222, 'nats'],
]);

function envMap(list) {
  const m = {};
  for (const kv of list || []) {
    const i = kv.indexOf('=');
    if (i > 0) m[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return m;
}

// Find username/password pairs, tokens and other secrets in a set of environment variables.
function detectLogins(env) {
  const logins = [];
  const used = new Set();
  for (const key of Object.keys(env)) {
    const m = key.match(/^(.*?)(PASSWORD|PASSWD)$/i) || key.match(/^(.*_)(PASS|PWD)$/i);
    if (!m || !env[key]) continue;
    const prefix = m[1];
    const userKey = ['USERNAME', 'USER', 'EMAIL', 'LOGIN']
      .map((s) => prefix + s)
      .find((k) => k !== key && env[k] !== undefined);
    const label = prefix.replace(/_+$/, '') || key;
    // MYSQL_ROOT_PASSWORD and friends: the user is root even though no variable says so.
    const user = userKey ? env[userKey] : /(^|_)ROOT_?$/i.test(prefix) ? 'root' : '';
    logins.push({ label, user, userKey: userKey || '', password: env[key], passwordKey: key });
    used.add(key);
    if (userKey) used.add(userKey);
  }
  for (const key of Object.keys(env)) {
    if (used.has(key) || !env[key]) continue;
    if (/(^|_)(AUTH_)?TOKEN$/i.test(key) && !/URL$/i.test(key)) {
      logins.push({ label: key.replace(/_?TOKEN$/i, '') || key, user: '', userKey: '', password: env[key], passwordKey: key, kind: 'token' });
      used.add(key);
    }
  }
  const secrets = [];
  for (const key of Object.keys(env)) {
    if (used.has(key) || !env[key]) continue;
    const v = env[key];
    if (/SECRET|(^|_)KEY$|PRIVATE|CREDENTIAL/i.test(key) || (/_URL$|_URI$|_DSN$/i.test(key) && /:\/\/[^/\s]*:[^@/\s]*@/.test(v))) {
      secrets.push({ key, value: v });
    }
  }
  return { logins, secrets };
}

function connectionString(kind, env, hostPort, host = 'localhost') {
  const enc = encodeURIComponent;
  const at = `${host}:${hostPort}`;
  switch (kind) {
    case 'postgres': {
      const u = env.POSTGRES_USER || env.PGUSER || 'postgres';
      const p = env.POSTGRES_PASSWORD || env.PGPASSWORD || '';
      const db = env.POSTGRES_DB || env.PGDATABASE || u;
      return `postgresql://${enc(u)}${p ? ':' + enc(p) : ''}@${at}/${enc(db)}`;
    }
    case 'mysql': {
      const u = env.MYSQL_USER || env.MARIADB_USER || 'root';
      const p = env.MYSQL_PASSWORD || env.MARIADB_PASSWORD || env.MYSQL_ROOT_PASSWORD || env.MARIADB_ROOT_PASSWORD || '';
      const db = env.MYSQL_DATABASE || env.MARIADB_DATABASE || '';
      return `mysql://${enc(u)}${p ? ':' + enc(p) : ''}@${at}/${enc(db)}`;
    }
    case 'mongodb': {
      const u = env.MONGO_INITDB_ROOT_USERNAME;
      const p = env.MONGO_INITDB_ROOT_PASSWORD;
      return u ? `mongodb://${enc(u)}:${enc(p || '')}@${at}/` : `mongodb://${at}/`;
    }
    case 'redis': {
      const p = env.REDIS_PASSWORD;
      return p ? `redis://:${enc(p)}@${at}` : `redis://${at}`;
    }
    case 'smtp':
      return `smtp://${at}`;
    default:
      return at;
  }
}

// Describe one published port: a web link, or a copyable connection string for databases etc.
function describePort({ hostIp, hostPort, containerPort, protocol = 'tcp', image = '', env = {}, host = 'localhost' }) {
  let kind = NON_HTTP_PORTS.get(containerPort) || '';
  if (!kind && /postgres|postgis|timescale/i.test(image) && containerPort === 5432) kind = 'postgres';
  const isHttp = protocol === 'tcp' && !kind;
  const scheme = [443, 8443, 9443].includes(containerPort) ? 'https' : 'http';
  return {
    hostIp: hostIp || '0.0.0.0',
    hostPort,
    containerPort,
    protocol,
    kind: kind || (isHttp ? 'http' : protocol),
    label: `${host}:${hostPort}`,
    url: isHttp ? `${scheme}://${host}:${hostPort}` : '',
    connection: isHttp ? '' : connectionString(kind, env, hostPort, host),
    lanExposed: !hostIp || hostIp === '0.0.0.0' || hostIp === '::',
    sharedWith: [],
  };
}

// Mark host ports that more than one container (of any engine) wants.
function flagPortClashes(items) {
  const byPort = new Map();
  for (const c of items) for (const p of c.published || []) {
    if (!p.hostPort) continue;
    const k = `${p.hostPort}/${p.protocol}`;
    if (!byPort.has(k)) byPort.set(k, []);
    byPort.get(k).push(c.name);
  }
  for (const c of items) for (const p of c.published || []) {
    if (!p.hostPort) continue;
    p.sharedWith = byPort.get(`${p.hostPort}/${p.protocol}`).filter((n) => n !== c.name);
  }
}

function tcpCheck(host, port, timeout = 400) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeout, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

module.exports = {
  run, cleanErr, refreshPathFromRegistry, envMap, detectLogins, connectionString, describePort, flagPortClashes,
  tcpCheck, freePort, NON_HTTP_PORTS,
};
