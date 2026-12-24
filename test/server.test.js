'use strict';
// Run with: node --test

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { createStore, cleanUrl } = require('../lib/store');
const { createStats, durationSeconds, sizeBytes } = require('../lib/stats');
const { createAutostart } = require('../lib/autostart');
const { answers, checkPort, createReach, isLocalUrl, listeningPorts } = require('../lib/net-tools');

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wharfkey-'));
  const files = { vaultFile: path.join(dir, 'vault.json'), settingsFile: path.join(dir, 'settings.json') };
  return { files, open: () => createStore(files), done: () => fs.rmSync(dir, { recursive: true }) };
}

test('URLs are completed, and anything that is not http is refused', () => {
  assert.equal(cleanUrl(' localhost:3000/x '), 'http://localhost:3000/x');
  assert.equal(cleanUrl('https://example.test'), 'https://example.test');
  assert.equal(cleanUrl(''), '');
  // eslint-disable-next-line no-script-url
  for (const url of ['javascript:alert(1)', 'javascript://x/%0aalert(1)', 'file:///c:/x', 'data:text/html,x', 'http://']) assert.throws(() => cleanUrl(url), /URL/, url);
});

test('links, pins and sign-in choices survive a restart', async () => {
  const t = tempStore();
  const s = t.open();
  const link = await s.addCustom({ name: 'Router', url: '192.168.1.1', username: 'admin', password: 'x', category: 'Home', icon: 'globe' });
  await Promise.all([s.setPin(`link:${link.id}`, true), s.setPin('shop', true), s.setAutostart({ podman: true }), s.setAutostart({ key: 'shop', on: true })]);
  const again = t.open();
  assert.deepEqual(again.vault.custom[0], { ...link, url: 'http://192.168.1.1', category: 'Home', icon: 'globe' });
  assert.deepEqual(again.settings.pins, [`link:${link.id}`, 'shop']);
  assert.deepEqual(again.settings.autostart, { podman: true, apps: ['shop'] });
  await again.deleteCustom(link.id);
  assert.deepEqual(t.open().settings.pins, ['shop'], 'deleting a link removes its pin');
  await assert.rejects(again.updateCustom(link.id, { name: 'x' }), /no longer exists/);
  await assert.rejects(again.setAutostart({ key: 'k8s:kind/shop', on: true }), /bad key/);
  t.done();
});

test('settings written by an older version still load', () => {
  const t = tempStore();
  fs.writeFileSync(t.files.settingsFile, '{"kube":{"contexts":{"kind-dev":false}}}');
  const s = t.open();
  assert.deepEqual(s.settings, { kube: { contexts: { 'kind-dev': false }, showSystemNamespaces: false }, pins: [], autostart: { podman: false, apps: [] }, setupDone: false, passwords: 'click', login: null, servers: [] });
  t.done();
});

test('a damaged vault is kept aside, not overwritten', async () => {
  const t = tempStore();
  fs.writeFileSync(t.files.vaultFile, '{"custom":[{"name":"precious"');
  await t.open().addCustom({ name: 'new' });
  const copy = fs.readdirSync(path.dirname(t.files.vaultFile)).find((f) => f.includes('unreadable'));
  assert.match(fs.readFileSync(path.join(path.dirname(t.files.vaultFile), copy), 'utf8'), /precious/);
  t.done();
});

test('a backup loads into another PC, twice, without duplicates', async () => {
  const a = tempStore();
  const b = tempStore();
  const from = a.open();
  await from.addCustom({ name: 'One', url: 'http://localhost:1', password: 'p' });
  await from.setApp('shop', { username: 'u', password: 'p' });
  const file = JSON.parse(JSON.stringify(from.backup()));
  const to = b.open();
  await to.addCustom({ name: 'Mine' });
  assert.deepEqual(await to.restore(file), { apps: 1, links: 1 });
  await to.restore(file);
  assert.deepEqual(to.vault.custom.map((l) => l.name), ['Mine', 'One']);
  assert.equal(to.vault.apps.shop.password, 'p');
  await assert.rejects(to.restore({ hello: 1 }), /not a Wharfkey backup/);
  // eslint-disable-next-line no-script-url
  await assert.rejects(to.restore({ ...file, links: [{ name: 'ok' }, { name: 'bad', url: 'javascript:alert(1)' }] }), /URL/);
  assert.equal(to.vault.custom.length, 2, 'a bad file changes nothing');
  a.done();
  b.done();
});

test('CPU is measured between two samples', async () => {
  assert.equal(Math.round(durationSeconds('2m39.25s') * 100), 15925);
  assert.equal(durationSeconds('500ms'), 0.5);
  assert.equal(durationSeconds(''), null);
  assert.equal(sizeBytes('1.5MB'), 1500000);
  assert.equal(sizeBytes('1GiB'), 1024 ** 3);
  assert.equal(sizeBytes('0B'), 0);
  let clock = 0;
  let cpu = 10;
  let reads = 0;
  const id = 'a'.repeat(64);
  const read = createStats({ now: () => clock, sources: () => [
    { conn: 'podman', read: async () => { reads += 1; return [{ id, cpu, memory: 0 }]; } },
    { conn: 'docker', read: async () => { throw new Error('off'); } },
  ] });
  clock = 10000;
  assert.equal((await read())['podman:aaaaaaaaaaaa'].cpu, null, 'one sample is not enough');
  clock = 12000;
  await read();
  assert.equal(reads, 1, 'tabs share a sample');
  clock = 15000;
  cpu = 11;
  assert.equal((await read())['podman:aaaaaaaaaaaa'].cpu, 20, '1 s of CPU in 5 s');
  clock = 20000;
  cpu = 0.2;
  assert.equal((await read())['podman:aaaaaaaaaaaa'].cpu, null, 'container restarted');
});

function fakeEngine(groups, { machine = 'running', failing = [] } = {}) {
  const calls = [];
  let state = machine;
  return {
    calls,
    machineState: async () => ({ state }),
    machineAction: async (a) => { calls.push(`machine ${a}`); state = 'running'; },
    list: async () => ({ ok: true, items: state === 'running' ? groups.map(([group, s]) => ({ engine: 'podman', group, groupLabel: group, state: s })) : [] }),
    groupAction: async (members, action) => {
      calls.push(`${action} ${members[0].group}`);
      if (failing.includes(members[0].group)) throw new Error('port in use');
    },
  };
}
const noDocker = { list: async () => { throw new Error('off'); } };

test('sign-in starts Podman and only the chosen, stopped apps', async () => {
  let clock = 0;
  const podman = fakeEngine([['shop', 'exited'], ['blog', 'running'], ['other', 'exited'], ['broken', 'exited']], { machine: 'stopped', failing: ['broken'] });
  const auto = createAutostart({ getSettings: () => ({ autostart: { podman: false, apps: ['shop', 'blog', 'broken', 'gone'] } }), podman, docker: noDocker, now: () => clock, wait: async (ms) => { clock += ms; } });
  const report = await auto.run();
  assert.deepEqual(podman.calls, ['machine start', 'start shop', 'start broken', 'start broken', 'start broken']);
  assert.deepEqual(report.lines.map((l) => [l.ok, l.text]), [
    [true, 'Started Podman'], [true, 'Started shop'], [true, 'blog was already running'],
    [false, 'broken did not start: port in use'], [false, 'gone was not found'],
  ]);
  assert.equal(report.running, false);
});

test('sign-in does nothing when nothing is chosen', async () => {
  const podman = fakeEngine([['shop', 'exited']], { machine: 'stopped' });
  await createAutostart({ getSettings: () => ({ autostart: { podman: false, apps: [] } }), podman, docker: noDocker }).run();
  assert.deepEqual(podman.calls, []);
});

test('only addresses on this PC are ever asked', async () => {
  for (const url of ['http://localhost:1', 'https://127.0.0.1/x', 'http://[::1]:5']) assert.equal(isLocalUrl(url), true, url);
  for (const url of ['http://example.com', 'http://localhost.evil.test', 'file:///x', 'http://169.254.169.254/', '']) assert.equal(isLocalUrl(url), false, url);
  const srv = http.createServer((req, res) => { res.statusCode = 500; res.end(); });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  const url = `http://127.0.0.1:${srv.address().port}/`;
  assert.equal(await answers(url), true, 'an error page is still an answer');
  srv.closeAllConnections();
  await new Promise((r) => { srv.close(r); });
  assert.equal(await answers(url), false);
});

test('reach never waits, and re-checks a page that was down sooner', async () => {
  let clock = 100000;
  let up = false;
  let checks = 0;
  const reach = createReach({ now: () => clock, check: async () => { checks += 1; return up; } });
  const settle = () => new Promise((r) => { setImmediate(r); });
  assert.equal(reach('http://localhost:1'), '');
  await settle();
  assert.equal(reach('http://localhost:1'), 'down');
  up = true;
  clock += 5000;
  reach('http://localhost:1');
  await settle();
  assert.equal(reach('http://localhost:1'), 'up');
  clock += 30000;
  reach('http://localhost:1');
  assert.equal(checks, 2);
  assert.equal(reach('http://example.com'), '');
});

test('port check tells free, used, claimed and reserved apart', async () => {
  const claims = new Map([[3000, ['shop-web']], [3001, ['blog']]]);
  const opts = { listening: async () => new Set([3002, 8080]), bind: async (p) => (p === 5000 ? 'EACCES' : '') };
  assert.deepEqual(await checkPort(3000, claims, opts), { port: 3000, status: 'claimed', claimedBy: ['shop-web'], next: 3003 });
  assert.equal((await checkPort(8080, claims, opts)).status, 'used');
  assert.equal((await checkPort(5000, claims, opts)).status, 'reserved');
  assert.equal((await checkPort(4000, claims, opts)).status, 'free');
});

test('port check sees a real listener', async () => {
  const out = ['  TCP    0.0.0.0:135            0.0.0.0:0              ABHÖREN', '  TCP    127.0.0.1:9000   127.0.0.1:50000  HERGESTELLT', '  TCP    [::1]:8025             [::]:0                 LISTENING', 'tcp        0      0 127.0.0.1:631           0.0.0.0:*               LISTEN'].join('\r\n');
  assert.deepEqual([...await listeningPorts({ exec: async () => ({ out }) })], [135, 8025, 631]);
  const srv = net.createServer();
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  assert.equal((await checkPort(srv.address().port, new Map())).status, 'used');
  await new Promise((r) => { srv.close(r); });
});
