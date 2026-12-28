// Sends two versions of Wharfkey through the same requests and compares every answer.
//   node test/parity/run.mjs "node server.js" "target/release/wharfkey serve"
// Podman and kubectl are stand-ins on Linux and Mac; on Windows only Docker is.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { engine } from './engine.mjs';

const here = import.meta.dirname;
const unix = process.platform !== 'win32';
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

// What may differ between two runs: ids, times, folders, and ports that were picked freely (those
// become 11111, 22222 and 33333).
function tidy(value, ctx) {
  const text = JSON.stringify(value, (key, v) => {
    if (['pid', 'startedAt', 'endedAt', 'exportedAt', 'ranAt', 'storedAt', 'version'].includes(key) && typeof v !== 'object') return key === 'startedAt' && v > 1e9 && v < 2e9 ? v : '(any)';
    if (key === 'cpu' && typeof v === 'number') return '(number)';
    if (['dependsOn', 'keyFile', 'certDir'].includes(key)) return undefined; // only the server itself uses these
    if (v === '' && ['configFiles', 'labelUrl', 'pod', 'workingDir'].includes(key)) return undefined; // left out for Kubernetes in the Node version
    if (key === 'jobs') return v.filter((j) => !['explode mine', 'Start shop'].includes(j.title)).slice(0, 9); // see "cannot work" below
    if (key === 'images') return [...v].sort((a, b) => a.id.localeCompare(b.id)); // unnamed ones come last in the Rust version
    return v;
  }) ?? 'null';
  return text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '(uuid)').replace(/srv-[0-9a-f]{8}/g, 'srv-(id)').replace(/"id":"[0-9a-f]{8}"/g, '"id":"(id)"')
    .replaceAll(JSON.stringify(ctx.home).slice(1, -1), '(home)').replaceAll(JSON.stringify(ctx.temp).slice(1, -1), '(temp)').replaceAll(String(ctx.port), '11111').replaceAll(String(ctx.e.port), '22222').replaceAll(String(ctx.forwarded || 'none'), '33333');
}
// Objects compare without caring about the order of their keys.
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

async function transcript(commandLine) {
  const e = await engine();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wharfkey-parity-'));
  const ctx = { e, port: await freePort(), temp, home: path.join(temp, 'home') };
  fs.mkdirSync(ctx.home);
  fs.mkdirSync(path.join(temp, 'bin'));
  fs.mkdirSync(path.join(temp, 'files'));
  fs.writeFileSync(path.join(temp, 'files', 'compose.yaml'), 'services: {}\n');
  if (unix) for (const tool of ['podman', 'kubectl']) { fs.copyFileSync(path.join(here, 'tool.mjs'), path.join(temp, 'bin', tool)); fs.chmodSync(path.join(temp, 'bin', tool), 0o755); }
  const calls = path.join(temp, 'calls.txt');
  fs.writeFileSync(calls, '');
  const env = { ...process.env, WHARFKEY_HOME: ctx.home, PORTAL_PORT: String(ctx.port), WHARFKEY_PORT: String(ctx.port), PORTAL_SIGN_IN: '0', PORTAL_DOCKER_HOST: `tcp://127.0.0.1:${e.port}`, PARITY_CALLS: calls, PARITY_FILES: path.join(temp, 'files'), WHARFKEY_SHORTCUT_DIR: path.join(temp, 'links') };
  if (unix) env.PATH = `${path.join(temp, 'bin')}:${process.env.PATH}`;
  else { for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') delete env[k]; env.PATH = 'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0'; env.PORTAL_KUBECTL = process.execPath; }
  const [cmd, ...args] = commandLine.split(' ');
  const server = spawn(cmd === 'node' ? process.execPath : path.resolve(cmd), args, { env, stdio: ['ignore', 'ignore', process.env.SHOW_ERRORS ? 'inherit' : 'ignore'] });
  const lines = [];
  let cookie = '';
  let key = ''; // the second half of a session, which version 1 does not have

  function raw(method, url, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port: ctx.port, method, path: url, headers: { Host: `localhost:${ctx.port}`, 'X-Portal': '1', ...(cookie ? { Cookie: cookie } : {}), ...(key ? { 'X-Wharfkey-Key': key } : {}), ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json; try { json = JSON.parse(text); } catch { json = undefined; } if (method !== 'GET' && json?.key) { ({ key } = json); delete json.key; } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
      });
      req.on('error', reject);
      req.end(data || undefined);
    });
  }
  const note = (name, status, value) => lines.push([name, status, sorted(JSON.parse(tidy(value ?? null, ctx)))]);
  async function ask(method, url, body, label = `${method} ${url} ${body === undefined ? '' : JSON.stringify(body)}`) {
    const r = await raw(method, url, body);
    note(JSON.parse(tidy(label.slice(0, 200), ctx)), r.status, r.json ?? r.text);
    return r.json;
  }
  async function finished(method, url, body) {
    const r = await raw(method, url, body);
    if (!r.json?.job) { note(`${url} ${JSON.stringify(body)}`.slice(0, 200), r.status, r.json); return; }
    let j;
    do { await sleep(40); j = (await raw('GET', `/api/jobs?id=${r.json.job}`)).json; } while (j.status === 'running');
    note(`task ${url} ${JSON.stringify(body)}`.slice(0, 200), r.status, j);
  }
  async function settled(label) {
    let before = '';
    for (let i = 0; i < 60; i++) {
      const s = (await raw('GET', '/api/state')).json;
      const now = JSON.stringify(s);
      if (now === before && !s.kube.loading && s.servers.every((x) => !x.status.pending) && !s.custom.some((x) => x.reach === '' && /localhost/.test(x.url)) && !s.items.some((x) => x.published.some((p) => p.reach === '' && p.url && x.state === 'running' && x.conn !== 'k8s'))) return note(label, 200, s);
      before = now;
      await sleep(250);
    }
    return note(`${label} (never settled)`, 0, before);
  }

  try {
    for (let i = 0; i < 100; i++) { if (await raw('GET', '/api/session').catch(() => null)) break; await sleep(100); }
    // The door: who may ask, and what the page is allowed to do. Each version has its own page, and must send it unchanged.
    const own = path.join(commandLine.startsWith('node ') ? path.dirname(commandLine.split(' ')[1]) : path.join(here, '..', '..'), 'public');
    const files = { page: 'index.html', script: 'js/app.js', icon: 'favicon.svg' };
    for (const [name, method, url, headers] of [['page', 'GET', '/', {}], ['script', 'GET', '/js/app.js', {}], ['icon', 'GET', '/favicon.svg', {}], ['missing', 'GET', '/nope.js', {}], ['outside', 'GET', '/../package.json', {}], ['post to page', 'POST', '/', {}], ['other host', 'GET', '/api/session', { Host: 'evil.test' }], ['no header', 'GET', '/api/session', { 'X-Portal': '' }], ['other origin', 'GET', '/api/session', { Origin: 'http://evil.test' }], ['own origin', 'GET', '/api/session', { Origin: `http://localhost:${ctx.port}` }]]) {
      const r = await raw(method, url, undefined, headers);
      const keep = ['content-type', 'cache-control', 'x-content-type-options', 'x-frame-options', 'referrer-policy', 'content-security-policy'];
      note(`door: ${name}`, r.status, { body: files[name] ? r.text === fs.readFileSync(path.join(own, files[name]), 'utf8') : r.json ? r.json : r.text.length, headers: Object.fromEntries(keep.map((k) => [k, r.headers[k]])) });
    }
    await ask('GET', '/api/nothing');
    await ask('PUT', '/api/pins', '{broken', 'broken JSON');
    await ask('PUT', '/api/pins', '[1]', 'a list instead of an object');
    await ask('PUT', '/api/pins', JSON.stringify({ key: 'x'.repeat(70000) }), 'too much data');

    await settled('state at the start');
    await ask('POST', '/api/setup', { passwords: 'sometimes' });
    await ask('POST', '/api/setup', { passwords: 'click' });
    await ask('POST', '/api/setup', { passwords: 'show' });

    // Links, saved logins, pins
    await ask('POST', '/api/vault/custom', { name: 'Router', url: '192.168.1.1', username: 'admin', password: 'x', category: 'Home', icon: 'globe', extra: 1 });
    await ask('POST', '/api/vault/custom', { name: ' ', url: '' });
    for (const url of ['javascript:alert(1)', 'http://', 'ftp://x', 'localhost:1/ü?a=b#c', 'HTTPS://EXAMPLE.test', 'a b']) await ask('POST', '/api/vault/custom', { name: 'n', url });
    const { custom } = (await raw('GET', '/api/state')).json;
    await ask('PUT', '/api/vault/custom', { id: custom[0].id, name: '', notes: 'n', icon: 'nope' });
    await ask('PUT', '/api/vault/custom', { id: 'gone', name: 'x' });
    await ask('DELETE', '/api/vault/custom', { id: 'gone' });
    await ask('PUT', '/api/vault/app', { key: 'docker:shop', url: 'https://shop.test', username: 'u', password: 'p' });
    await ask('PUT', '/api/vault/app', { key: '__proto__', username: 'u' });
    await ask('PUT', '/api/vault/app', { key: 'docker:data', url: '' });
    await ask('PUT', '/api/pins', { key: `link:${custom[0].id}`, on: true });
    await ask('PUT', '/api/pins', { key: 'docker:shop', on: true });
    await ask('PUT', '/api/pins', { key: '', on: true });
    await ask('PUT', '/api/autostart', { podman: true });
    await ask('PUT', '/api/autostart', { key: 'docker:shop', on: true });
    await ask('PUT', '/api/autostart', { key: 'k8s:a/b', on: true });
    const backup = await ask('GET', '/api/backup');
    await ask('DELETE', '/api/vault/custom', { id: custom[0].id });
    await ask('POST', '/api/backup', backup, 'load the backup');
    await ask('POST', '/api/backup', { hello: 1 });
    await ask('POST', '/api/backup', { ...backup, links: [{ name: 'bad', url: 'javascript:x' }] }, 'load a bad backup');
    await settled('state with links');

    // Reading and controlling containers
    const box = (n) => n.repeat(64).slice(0, 64);
    for (const q of ['conn=docker&id=ID', 'conn=docker&id=../x', 'conn=nope&id=ID', 'conn=docker&id=ID&tail=3']) await ask('GET', `/api/logs?${q.replace('ID', box('a1'))}`);
    await ask('GET', '/api/stats', undefined, 'load, first sample');
    for (const b of [{ conn: 'docker', scope: 'group', group: 'docker:shop', action: 'stop' }, { conn: 'docker', scope: 'group', group: 'docker:shop', action: 'start' }, { conn: 'docker', scope: 'item', id: box('b1'), action: 'restart' }, { conn: 'docker', scope: 'group', group: 'gone', action: 'stop' }, { conn: 'docker', scope: 'item', id: 'x', action: 'stop' }, { conn: 'docker', scope: 'item', id: box('b1'), action: 'explode' }, { conn: 'nope', scope: 'item', id: box('b1'), action: 'stop' }]) await ask('POST', '/api/action', b);
    await ask('POST', '/api/containers/exec', { conn: 'docker', id: box('a1'), command: 'echo hi' });
    await ask('POST', '/api/containers/exec', { conn: 'docker', id: box('a1'), command: '  ' });
    await ask('GET', `/api/containers/inspect?conn=docker&id=${box('a1')}`);
    await ask('POST', '/api/containers/remove', { conn: 'docker', id: box('c1') });
    await ask('POST', '/api/containers/remove', { conn: 'docker', id: '0'.repeat(64) });

    // New containers
    await finished('POST', '/api/containers/run', { conn: 'docker', image: 'nginx', name: 'new', ports: '8081:80\n53/udp', env: 'A=1\nB=x y', volumes: 'data:/data\nC:\\x y:/w:ro', restart: 'always', command: 'run "a b" \'c\'', networkName: 'shop' });
    await finished('POST', '/api/containers/run', { conn: 'docker', image: 'missing:1', network: true, ports: '80' });
    await finished('POST', '/api/containers/run', { conn: 'docker', image: 'nginx', name: 'taken' });
    await finished('POST', '/api/containers/run', { conn: 'docker', image: 'broken' });
    for (const form of [{ image: '' }, { image: 'a b' }, { image: 'x', name: '-a' }, { image: 'x', ports: 'eighty' }, { image: 'x', ports: '1:99999' }, { image: 'x', env: '1=2' }, { image: 'x', volumes: 'y' }, { image: 'x', networkName: 'a b' }]) await finished('POST', '/api/containers/run', { conn: 'docker', ...form });

    // Images, stored files, volumes, networks
    for (const u of ['images?conn=docker', 'images?conn=nope', 'images/details?conn=docker&ref=nginx', 'images/details?conn=docker&ref=missing', 'images/search?conn=docker&term=redis', 'images/search?conn=docker&term=offline', 'images/search?conn=docker&term=%20', 'volumes?conn=docker', 'networks?conn=docker', 'archives']) await ask('GET', `/api/${u}`);
    await finished('POST', '/api/images/pull', { conn: 'docker', image: 'reg.lan:5000/a/b' });
    await finished('POST', '/api/images/pull', { conn: 'docker', image: 'broken' });
    await finished('POST', '/api/images/pull', { conn: 'docker', image: '$(x)' });
    for (const [p, b] of [['images/tag', { ref: 'nginx', target: 'reg.lan:5000/mine:1' }], ['images/tag', { ref: 'nginx', target: '' }], ['images/remove', { ref: 'nginx:latest' }], ['images/remove', { ref: 'used' }], ['images/prune', { all: false }], ['images/prune', { all: true }], ['volumes/create', { name: 'v1' }], ['volumes/create', { name: '../v' }], ['volumes/remove', { name: 'busy' }], ['networks/create', { name: 'n1' }], ['networks/remove', { name: 'n1' }]]) await ask('POST', `/api/${p}`, { conn: 'docker', ...b });
    await finished('POST', '/api/images/store', { conn: 'docker', ref: 'docker.io/library/nginx:latest' });
    await ask('GET', '/api/archives');
    await finished('POST', '/api/archives/load', { conn: 'docker', name: 'docker.io_library_nginx_latest.tar' });
    await finished('POST', '/api/archives/load', { conn: 'docker', name: '../settings.json' });
    await ask('POST', '/api/archives/remove', { name: 'docker.io_library_nginx_latest.tar' });
    await ask('GET', '/api/jobs?id=nope');
    await ask('POST', '/api/jobs/cancel', { id: 'nope' });

    // Compose
    await ask('GET', '/api/stacks');
    for (const b of [{ name: 'Mine', yaml: 'services:' }, { name: 'mine', yaml: 'x: 1' }, { name: 'mine', yaml: 'services :\r\n  a: {}', env: 'A=1\r\n', isNew: true }, { name: 'mine', yaml: 'services:', isNew: true }, { name: 'mine', yaml: 'services:\n  b: {}', env: null }]) await ask('POST', '/api/stacks/save', { conn: 'podman', ...b });
    await ask('POST', '/api/stacks/save', { conn: 'nope', name: 'x', yaml: 'services:' });
    await ask('GET', '/api/stacks');
    await ask('GET', '/api/stacks/file?name=mine&conn=podman');
    await ask('GET', '/api/stacks/file?name=gone&conn=podman');
    // The Rust version says at once that these cannot work; the Node version starts a task that fails.
    for (const b of [{ name: 'shop', conn: 'docker', action: 'up' }, { name: 'mine', conn: 'podman', action: 'explode' }]) {
      const r = await raw('POST', '/api/stacks/act', b);
      if (r.json.job) await sleep(300);
      note(`cannot work: ${b.name}`, 0, r.json.error || (await raw('GET', `/api/jobs?id=${r.json.job}`)).json.last);
    }
    if (unix) {
      await finished('POST', '/api/stacks/act', { name: 'mine', conn: 'podman', action: 'update' });
      await finished('POST', '/api/stacks/act', { name: 'blog', conn: 'podman', action: 'down' });
      await ask('GET', '/api/stacks/file?name=blog&conn=podman');
      await ask('POST', '/api/stacks/save', { conn: 'podman', name: 'fail', yaml: 'services:' });
      await finished('POST', '/api/stacks/act', { name: 'fail', conn: 'podman', action: 'up' });
      await ask('POST', '/api/stacks/forget', { name: 'fail' });
    }
    await ask('POST', '/api/stacks/forget', { name: 'mine' });
    await ask('POST', '/api/stacks/forget', { name: '..' });

    // Another server
    for (const b of [{ host: '-oProxyCommand=x' }, { host: 'a', user: 'b;c' }, { host: 'a', port: '99999' }, { host: 'a', keyFile: 'nope' }, { host: 'a', type: 'tls', certDir: temp }, { type: 'tcp', host: '127.0.0.1', port: 1 }, { type: 'tcp', host: '127.0.0.1', port: String(e.port) }]) {
      const r = await raw('POST', '/api/servers/test', b);
      note(`test ${JSON.stringify(b)}`.slice(0, 120).replace(temp.replaceAll('\\', '\\\\'), '(temp)').replace(String(e.port), '22222'), r.status, r.json);
    }
    const { json: added } = await raw('POST', '/api/servers', { type: 'tcp', host: '127.0.0.1', port: e.port, name: 'Lab' });
    note('add a server', 200, { ...added, count: undefined }); // the Rust version adds the number of containers
    await settled('state with a server');
    await ask('POST', '/api/action', { conn: added.conn, scope: 'group', group: `${added.conn}:data`, action: 'stop' });
    await ask('GET', `/api/volumes?conn=${added.conn}`);
    await ask('DELETE', '/api/servers', { conn: added.conn });
    await ask('DELETE', '/api/servers', { conn: 'docker' });
    await ask('GET', `/api/volumes?conn=${added.conn}`);

    // Podman and Kubernetes
    if (unix) {
      for (const b of [{ scope: 'group', group: 'blog', action: 'stop' }, { scope: 'item', name: 'blog_web_1', action: 'restart' }, { scope: 'item', name: 'blog_web_1', action: 'stop' }, { scope: 'item', name: 'alone', action: 'start' }, { scope: 'group', group: 'alone', action: 'start' }, { scope: 'item', name: '--all', action: 'stop' }]) await ask('POST', '/api/action', { conn: 'podman', ...b });
      await ask('GET', '/api/logs?conn=podman&name=blog_web_1&tail=5');
      await ask('POST', '/api/machine/restart', {});
      const kube = { conn: 'k8s', context: 'kind-dev', namespace: 'team' };
      for (const b of [{ scope: 'item', kind: 'Deployment', name: 'web', action: 'stop' }, { scope: 'item', kind: 'StatefulSet', name: 'db', action: 'start' }, { scope: 'item', kind: 'Deployment', name: 'slow', action: 'restart' }, { scope: 'group', action: 'stop' }, { scope: 'group', action: 'start' }, { scope: 'item', kind: 'Pod', name: 'x', action: 'stop' }, { scope: 'item', kind: 'Deployment', name: 'gone', action: 'stop' }, { scope: 'group', namespace: 'empty', action: 'stop' }, { scope: 'group', context: 'prod', action: 'stop' }]) await ask('POST', '/api/action', { ...kube, ...b });
      await ask('GET', '/api/logs?conn=k8s&context=kind-dev&namespace=team&kind=Deployment&name=web');
      ctx.forwarded = (await raw('POST', '/api/k8s/forward', { ...kube, service: 'db', port: 5432 })).json.localPort;
      await settled('state with a forward');
      await ask('POST', '/api/k8s/forward/stop', { key: 'kind-dev|team|db|5432' });
      await ask('POST', '/api/k8s/forward', { ...kube, service: 'slow', port: 90 });
      await ask('POST', '/api/k8s/forward', { ...kube, service: 'nope', port: 1 });
      await ask('PUT', '/api/settings/kube', { contexts: { 'minikube-old': false }, showSystemNamespaces: true });
      await settled('state with system namespaces');
    }

    // Ports
    const listening = net.createServer().listen(0, '127.0.0.1');
    await new Promise((r) => { listening.once('listening', r); });
    for (const port of [listening.address().port, 41080, 0, 70000, 'x', '']) { const r = await raw('GET', `/api/port?port=${port}`); if (r.json.next !== undefined) r.json.next = '(any)'; if (r.json.port) r.json.port = '(asked)'; note(`port ${port === listening.address().port ? 'in use' : port}`, r.status, r.json); }
    await ask('GET', `/api/reach?url=http://localhost:${ctx.port}/`, undefined, 'reach: itself');
    await ask('GET', '/api/reach?url=http://127.0.0.1:1/');
    await ask('GET', '/api/reach?url=http://example.com/');
    listening.close();

    // Never show passwords
    await ask('PUT', '/api/settings/passwords', { mode: 'x' });
    await ask('PUT', '/api/settings/passwords', { mode: 'never' });
    await settled('state without passwords');
    await ask('GET', '/api/backup');
    await ask('GET', '/api/images/details?conn=docker&ref=nginx', undefined, 'details without secrets');
    await ask('GET', `/api/containers/inspect?conn=docker&id=${box('a1')}`, undefined, 'inspect without secrets');
    await ask('PUT', '/api/vault/app', { key: 'docker:shop', username: 'u2', password: '' }, 'a form without its password');
    await ask('PUT', '/api/settings/passwords', { mode: 'show' });
    await settled('state with passwords again');

    // Sign-in
    await ask('PUT', '/api/settings/login', { user: 'me', password: 'short' });
    const on = await raw('PUT', '/api/settings/login', { user: ' Me ', password: 'correct horse' });
    note('sign-in on', on.status, { ...on.json, cookie: on.headers['set-cookie'][0].replace(/=[\w-]{43};/, '=(token);') });
    await ask('GET', '/api/state', undefined, 'without a session');
    await ask('GET', '/api/session');
    await ask('POST', '/api/session', { user: 'me', password: 'wrong' });
    const inside = await raw('POST', '/api/session', { user: 'ME', password: 'correct horse' });
    [cookie] = inside.headers['set-cookie'][0].split(';');
    await ask('GET', '/api/session', undefined, 'signed in');
    await ask('PUT', '/api/settings/login', { user: '', current: 'wrong' });
    const out = await raw('DELETE', '/api/session');
    note('sign out', out.status, { ...out.json, cookie: out.headers['set-cookie'][0] });
    await ask('GET', '/api/session', undefined, 'signed out');
    for (let i = 0; i < 4; i++) await ask('POST', '/api/session', { user: 'me', password: 'wrong' }, 'wrong again');
    note('too many tries', (await raw('POST', '/api/session', { user: 'me', password: 'correct horse' })).status, null);
  } finally {
    server.kill();
    e.close();
  }
  // How apps are stopped is better than in version 1 (see stop_all in src/util.rs), so only the result is compared.
  note('asked of the engine', 0, e.seen.filter((s) => !/\/stop$/.test(s.call)));
  note('asked of the tools', 0, fs.readFileSync(calls, 'utf8').replaceAll(temp, '(temp)').replace(/-port \d+|\d+:(\d+) --address/g, '(free):$1 --address').split('\n').filter((l) => !/^podman (pod )?stop /.test(l)));
  const files = {};
  for (const f of ['vault.json', 'settings.json']) { files[f] = JSON.parse(fs.readFileSync(path.join(ctx.home, f), 'utf8')); }
  if (files['settings.json'].login) Object.assign(files['settings.json'].login, { salt: '(salt)', hash: '(hash)' });
  note('files', 0, files);
  return lines;
}

// The page shows the message and only looks for 401. The Rust version is more exact about the number.
const PLAIN_ERRORS = new Set([400, 404, 500, 502]);
function differences(a, b, at = '') {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (at === '.1' && PLAIN_ERRORS.has(a) && PLAIN_ERRORS.has(b)) return [];
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => differences(a[k], b[k], `${at}.${k}`));
  return [`${at}: ${JSON.stringify(a)?.slice(0, 260)}  |  ${JSON.stringify(b)?.slice(0, 260)}`];
}

const [one, two] = await Promise.all(process.argv.slice(2, 4).map(transcript));
let different = 0;
for (let i = 0; i < Math.max(one.length, two.length); i++) {
  const found = differences(one[i], two[i]);
  if (found.length) { different += 1; console.log(`DIFFERENT ${JSON.stringify(one[i]?.[0])}`); found.slice(0, 40).forEach((d) => console.log(`   ${d}`)); }
}
console.log(`${one.length} answers compared, ${different} different`);
process.exit(different ? 1 : 0);
