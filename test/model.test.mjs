import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../public/js/model.js', import.meta.url), 'utf8');
const m = await import(`data:text/javascript,${encodeURIComponent(source)}`);

const container = (group, service, extra = {}) => ({
  engine: 'podman', id: `${group}-${service}`, name: `${group}_${service}_1`, service, image: `${service}:latest`, state: 'running', exitCode: 0,
  group, groupLabel: group, groupKind: 'compose', workingDir: '', labelUrl: '', published: [], internal: [], logins: [], secrets: [], ...extra,
});
const web = (port, extra) => ({ kind: 'http', label: `localhost:${port}`, url: `http://localhost:${port}`, hostPort: port, connection: '', sharedWith: [], reach: 'up', ...extra });
const login = (label, user, password, kind) => ({ label, user, userKey: user && 'U', password, passwordKey: `${label}_PASSWORD`, kind });
const state = (items, extra = {}) => ({ items, vault: {}, custom: [], pins: [], autostart: { podman: false, apps: [] }, ...extra });

test('the same login on several containers is shown once', () => {
  const [app] = m.buildApps(state([
    container('shop', 'backup', { logins: [login('PG', 'shop', 'pw')] }),
    container('shop', 'db', { logins: [login('POSTGRES', 'shop', 'pw')] }),
    container('shop', 'web', { logins: [login('POSTGRES', '', 'pw'), login('SEED_ADMIN', 'admin@shop.test', 'secret')] }),
  ]));
  assert.deepEqual(app.logins.map((l) => [l.label, l.user, l.password, l.from]), [
    ['Seed admin', 'admin@shop.test', 'secret', ['web']],
    ['Postgres', 'shop', 'pw', ['db', 'backup', 'web']],
  ]);
});

test('two users with the same password stay apart', () => {
  const [app] = m.buildApps(state([container('x', 'a', { logins: [login('ADMIN', 'admin', 'pw'), login('POSTGRES', 'db', 'pw')] })]));
  assert.equal(app.logins.length, 2);
});

test('status ignores finished one-off jobs and normal stops', () => {
  const status = (...items) => m.buildApps(state(items))[0].status;
  const off = (service, exitCode, extra) => container('x', service, { state: 'exited', exitCode, ...extra });
  assert.equal(status(container('x', 'web'), off('migrate', 0)), 'running');
  assert.equal(status(container('x', 'web'), off('worker', 0)), 'partial');
  assert.equal(status(off('web', 143), off('db', 137)), 'stopped');
  assert.equal(status(off('web', 1)), 'error');
  assert.equal(status(container('x', 'web', { engine: 'k8s', state: 'starting', desired: 1, ready: 0 })), 'starting');
});

test('an app that is stopping has not stopped yet', () => {
  const app = (...items) => m.buildApps(state(items))[0];
  const stopping = app(container('x', 'web', { state: 'stopping' }), container('x', 'db', { state: 'exited' }));
  assert.equal(stopping.anyOn, true);
  assert.equal(app(container('x', 'web', { state: 'exited' })).anyOn, false);
});

test('an app that is unhealthy, paused or keeps giving up says so, and can be stopped', () => {
  const app = (...items) => m.buildApps(state(items))[0];
  const see = (a) => [a.status, m.statusText(a), a.anyOn, a.attention];
  assert.deepEqual(see(app(container('x', 'web', { health: 'unhealthy' }), container('x', 'db', { health: 'healthy' }))), ['unhealthy', '1 of 2 unhealthy', true, true]);
  assert.deepEqual(see(app(container('x', 'web', { state: 'restarting', exitCode: 1 }), container('x', 'db'))), ['looping', 'Keeps restarting', true, true]);
  assert.deepEqual(see(app(container('x', 'web', { state: 'paused' }))), ['paused', 'Paused', true, false]);
  assert.deepEqual(see(app(container('x', 'web', { state: 'exited', exitCode: 1 }), container('x', 'db'))), ['partial', '1 of 2 running', true, true]);
  assert.deepEqual(see(app(container('x', 'web', { state: 'exited', exitCode: 1 }))), ['error', 'Stopped with an error', false, false]);
  assert.deepEqual(see(app(container('x', 'web', { health: 'starting' }))), ['running', 'Running', true, false]);
});

test('the main address is your own, then the label, then the web part', () => {
  const items = [container('x', 'api', { published: [web(8000)] }), container('x', 'frontend', { published: [web(3000)] })];
  assert.equal(m.buildApps(state(items))[0].url, 'http://localhost:3000');
  assert.equal(m.buildApps(state([...items, container('x', 'z', { labelUrl: 'http://localhost:9' })]))[0].url, 'http://localhost:9');
  assert.equal(m.buildApps(state(items, { vault: { x: { url: 'https://x.test' } } }))[0].url, 'https://x.test');
  // eslint-disable-next-line no-script-url
  assert.equal(m.buildApps(state([container('x', 'z', { labelUrl: 'javascript:alert(1)' })]))[0].url, '');
});

test('pinned apps come first', () => {
  const s = state([container('a', 'web'), container('b', 'web')], { pins: ['b'] });
  assert.deepEqual(m.buildApps(s).map((a) => a.name), ['b', 'a']);
});

test('the logins page lists saved, found and link logins without repeating one', () => {
  const s = state([container('shop', 'web', { logins: [login('ADMIN', 'admin', 'pw')] })], {
    vault: { shop: { url: '', username: 'admin', password: 'pw' } },
    custom: [{ id: '1', name: 'Router', url: 'http://192.168.1.1', username: 'root', password: 'r' }, { id: '2', name: 'No login', url: 'http://x.test' }],
  });
  assert.deepEqual(m.allLogins(s, m.buildApps(s)).map((r) => [r.app, r.label, r.user]), [['shop', 'Saved by you', 'admin'], ['Router', 'Saved link', 'root']]);
});

test('a database login points at the database port, or nowhere', () => {
  const db = { logins: [login('POSTGRES', 'u', 'p')] };
  const address = (published) => {
    const s = state([container('shop', 'web', { published: [web(8080)] }), container('shop', 'db', { ...db, published })]);
    const [row] = m.allLogins(s, m.buildApps(s));
    return [row.url, row.address];
  };
  assert.deepEqual(address([web(5433, { kind: 'postgres', url: '', connection: 'postgresql://x' })]), ['', 'localhost:5433']);
  assert.deepEqual(address([]), ['', '']);
});

test('ports are sorted and include database ports', () => {
  const s = state([container('shop', 'web', { published: [web(8080)] }), container('shop', 'db', { published: [web(5432, { kind: 'postgres', url: '', connection: 'postgresql://x' })] })]);
  assert.deepEqual(m.allPorts(m.buildApps(s)).map((p) => [p.port, p.kind]), [[5432, 'postgres'], [8080, 'http']]);
});

test('links are grouped, ungrouped ones last, pinned ones first', () => {
  const links = [{ id: '1', name: 'Z' }, { id: '2', name: 'B', category: 'Work' }, { id: '3', name: 'C', category: 'Work' }];
  assert.deepEqual(m.linkGroups(links, ['link:3'], '').map(([n, l]) => [n, l.map((x) => x.name)]), [['Work', ['C', 'B']], ['', ['Z']]]);
  assert.deepEqual(m.linkGroups(links, [], 'work').map(([n]) => n), ['Work']);
});
