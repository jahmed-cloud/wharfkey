'use strict';
// Everything the page can ask for. Each entry: 'METHOD /path': (request) => answer.
// request: { query, body(), setSession(token), token }

const { flagPortClashes } = require('./util');
const { createPodman } = require('./podman');
const { createKube } = require('./kube');
const { createStore } = require('./store');
const { createListeners } = require('./listeners');
const { createStats } = require('./stats');
const { createAutostart } = require('./autostart');
const { createAuth } = require('./auth');
const { createJobs } = require('./jobs');
const { createConnections } = require('./connections');
const { createCompose } = require('./compose');
const { createArchives } = require('./archives');
const { createShortcuts } = require('./shortcuts');
const { createReach, answers, isLocalUrl, checkPort } = require('./net-tools');
const path = require('node:path');

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const PODMAN_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,200}$/;
const CONTAINER_ID = /^[a-f0-9]{12,64}$/;
const SECRET_NAME = /PASS|PWD|SECRET|TOKEN|KEY|CREDENTIAL|_URL=|_URI=|_DSN=/i;

function createApi({ home, port, version }) {
  const store = createStore({ vaultFile: path.join(home, 'vault.json'), settingsFile: path.join(home, 'settings.json') });
  const auth = createAuth({ store });
  const jobs = createJobs();
  const connections = createConnections({ store });
  const { docker } = connections;
  const podman = createPodman();
  const kube = createKube({ getSettings: () => store.settings });
  const compose = createCompose({ dir: path.join(home, 'stacks'), connections });
  const archives = createArchives({ dir: path.join(home, 'images') });
  const listeners = createListeners({ ownPort: port });
  const allowed = (url) => {
    if (isLocalUrl(url)) return true;
    try {
      const u = new URL(url);
      return /^https?:$/.test(u.protocol) && connections.servers().some((c) => c.server.host.toLowerCase() === u.hostname);
    } catch {
      return false;
    }
  };
  const reach = createReach({ allowed });
  const stats = createStats({ sources: () => [{ conn: 'podman', read: podman.stats }, { conn: 'docker', read: docker.stats }, ...connections.servers().map((c) => ({ conn: c.conn, read: c.docker.stats }))] });
  const shortcuts = createShortcuts({ home, port });
  const autostart = createAutostart({ getSettings: () => store.settings, podman, docker });

  // -- State -----------------------------------------------------------------------------------

  // Containers on this PC, without listing one twice when Podman also answers Docker's address.
  async function localContainers() {
    const [p, d] = await Promise.all([podman.list(), docker.list()]);
    const seen = new Set(p.items.map((i) => i.id));
    const dockerItems = d.items.filter((i) => !seen.has(i.id));
    const items = [...p.items, ...dockerItems];
    flagPortClashes(items);
    return { p, d, dockerItems, items };
  }

  // "never": passwords do not leave the server at all.
  function withoutPasswords(state) {
    const entry = (e) => ({ ...e, password: '', hasPassword: Boolean(e.password) });
    return {
      ...state,
      items: state.items.map((i) => ({
        ...i, logins: [], secrets: [],
        published: i.published.map((p) => ({ ...p, connection: p.connection.replace(/:\/\/([^:@/]*):[^@]*@/, '://$1@') })),
        ...(i.forwards ? { forwards: i.forwards.map((f) => (f.active ? { ...f, active: { ...f.active, connection: f.active.connection.replace(/:\/\/([^:@/]*):[^@]*@/, '://$1@') } } : f)) } : {}),
      })),
      vault: Object.fromEntries(Object.entries(state.vault).map(([k, e]) => [k, entry(e)])),
      custom: state.custom.map(entry),
    };
  }

  async function getState() {
    const { p, d, dockerItems, items } = await localContainers();
    const k = kube.snapshot();
    const servers = connections.snapshot();
    for (const s of servers) flagPortClashes(s.items);
    const containers = [...items, ...servers.flatMap((s) => s.items)];
    for (const c of containers) for (const x of c.published) x.reach = x.url && c.state === 'running' ? reach(x.url, c.startedAt) : '';
    const s = store.settings;
    const state = {
      podman: { ok: p.ok, installed: p.installed !== false, error: p.error || '', machine: p.machine || { state: 'running' }, count: p.items.length },
      docker: { ...d.status, ok: d.ok, count: dockerItems.length },
      kube: { installed: k.installed, version: k.version, loading: k.loading, current: k.current, contexts: k.contexts, count: k.items.length, showSystemNamespaces: s.kube.showSystemNamespaces },
      servers: servers.map(({ items: list, keyFile, certDir, ...rest }) => ({ ...rest, count: list.length })),
      items: [...containers, ...k.items],
      vault: store.vault.apps,
      custom: store.vault.custom.map((c) => ({ ...c, reach: c.url ? reach(c.url) : '' })),
      pins: s.pins,
      autostart: { ...s.autostart, report: autostart.report },
      passwords: s.passwords,
      signIn: s.login ? s.login.user : '',
      startup: await shortcuts.startup(),
      home, version,
      jobs: jobs.list().slice(0, 12),
    };
    return s.passwords === 'never' ? withoutPasswords(state) : state;
  }

  async function portClaims() {
    const claims = new Map([[port, ['Wharfkey']]]);
    for (const c of (await localContainers()).items) for (const p of c.published) claims.set(p.hostPort, [...(claims.get(p.hostPort) || []), c.name]);
    return claims;
  }

  // -- Start, stop, restart --------------------------------------------------------------------

  async function act(b) {
    if (!['start', 'stop', 'restart'].includes(b.action)) throw bad('unknown action');
    if (b.conn === 'k8s') {
      return b.scope === 'item' ? kube.itemAction({ context: b.context, namespace: b.namespace, kind: b.kind, name: b.name }, b.action)
        : kube.groupAction({ context: b.context, namespace: b.namespace }, b.action);
    }
    const engine = b.conn === 'podman' ? podman : connections.get(b.conn).docker;
    if (b.scope === 'item') {
      if (b.conn === 'podman' ? !PODMAN_NAME.test(b.name || '') : !CONTAINER_ID.test(b.id || '')) throw bad('unknown container');
      await engine.itemAction(b.conn === 'podman' ? b.name : b.id, b.action);
    } else {
      const list = await engine.list();
      if (!list.ok) throw bad(list.error || (list.status && list.status.reason) || 'Not available', 502);
      const members = list.items.filter((c) => c.group === b.group);
      if (!members.length) throw bad('That app no longer exists', 404);
      await engine.groupAction(members, b.action);
    }
    if (String(b.conn).startsWith('srv-')) await connections.refresh(b.conn);
    return undefined;
  }

  async function logs(q) {
    const tail = Math.min(Math.max(Number(q.get('tail')) || 300, 10), 5000);
    const conn = q.get('conn');
    if (conn === 'k8s') return kube.logs({ context: q.get('context'), namespace: q.get('namespace'), kind: q.get('kind'), name: q.get('name') }, tail);
    if (conn === 'podman') {
      if (!PODMAN_NAME.test(q.get('name') || '')) throw bad('unknown container');
      return podman.logs(q.get('name'), tail);
    }
    if (!CONTAINER_ID.test(q.get('id') || '')) throw bad('unknown container');
    return connections.get(conn).docker.logs(q.get('id'), tail);
  }

  const manage = (conn) => connections.get(conn).manage;
  const container = (id) => {
    if (!CONTAINER_ID.test(id || '')) throw bad('unknown container');
    return id;
  };
  const placeOf = (conn) => connections.get(conn).name;
  const job = (title, conn, kind, work) => ({ job: jobs.start(title, work, { conn, kind, place: placeOf(conn) }).id });

  async function findStack(name, conn) {
    const { items } = await localContainers();
    const stack = (await compose.list([...items, ...connections.snapshot().flatMap((s) => s.items)])).find((s) => s.name === name && s.conn === conn);
    if (!stack) throw bad('That compose project no longer exists', 404);
    return stack;
  }

  const ok = async (work) => {
    await work;
    return { ok: true };
  };

  // -- Routes ----------------------------------------------------------------------------------

  // Work before signing in.
  const open = {
    'GET /api/session': ({ token }) => ({ app: 'wharfkey', pid: process.pid, version, signIn: auth.required(), signedIn: auth.allows(token), setupDone: store.settings.setupDone }),
    'POST /api/session': async ({ body, setSession }) => {
      const b = await body();
      setSession(await auth.signIn(b.user, b.password));
      return { ok: true };
    },
  };

  const routes = {
    'DELETE /api/session': ({ token, setSession }) => {
      auth.signOut(token);
      setSession('');
      return { ok: true };
    },
    'POST /api/setup': async ({ body, setSession }) => {
      const b = await body();
      if (store.settings.setupDone) throw bad('Setup is already done. Change these choices in Settings.');
      await store.setPasswords(b.passwords);
      if (b.login && b.login.user) setSession(await auth.change({ user: b.login.user, password: b.login.password }));
      await store.finishSetup();
      return { ok: true };
    },
    'PUT /api/settings/passwords': async ({ body }) => ok(store.setPasswords((await body()).mode)),
    'PUT /api/settings/login': async ({ body, setSession }) => {
      setSession(await auth.change(await body()));
      return { ok: true };
    },

    'PUT /api/settings/startup': async ({ body }) => ok(shortcuts.setStartup((await body()).on === true)),

    'GET /api/state': () => getState(),
    'GET /api/stats': () => stats(),
    'POST /api/action': async ({ body }) => ok(act(await body())),
    'GET /api/logs': async ({ query }) => ({ text: await logs(query) }),
    'GET /api/reach': async ({ query }) => {
      if (!allowed(query.get('url') || '')) throw bad('Only addresses on this PC and your servers can be checked');
      return { up: await answers(query.get('url'), { allowed }) };
    },
    'GET /api/port': async ({ query }) => {
      const n = Number(query.get('port'));
      if (!Number.isInteger(n) || n < 1 || n > 65535) throw bad('Enter a port between 1 and 65535');
      return checkPort(n, await portClaims());
    },
    'GET /api/listeners': async ({ query }) => ({ listeners: await listeners(query.get('force') === '1') }),
    'PUT /api/pins': async ({ body }) => {
      const b = await body();
      return ok(store.setPin(b.key, b.on));
    },
    'PUT /api/autostart': async ({ body }) => ok(store.setAutostart(await body())),
    'GET /api/backup': () => {
      const b = store.backup();
      if (store.settings.passwords !== 'never') return b;
      return { ...b, apps: Object.fromEntries(Object.entries(b.apps).map(([k, e]) => [k, { ...e, password: '' }])), links: b.links.map((l) => ({ ...l, password: '' })) };
    },
    'POST /api/backup': async ({ body }) => store.restore(await body(5 * 1024 * 1024)),

    'POST /api/machine/start': () => ok(podman.machineAction('start')),
    'POST /api/machine/stop': () => ok(podman.machineAction('stop')),
    'POST /api/machine/restart': () => ok(podman.machineAction('restart')),
    'POST /api/k8s/forward': async ({ body }) => {
      const b = await body();
      return kube.forwardStart({ context: b.context, namespace: b.namespace, service: b.service, port: Number(b.port) });
    },
    'POST /api/k8s/forward/stop': async ({ body }) => {
      kube.forwardStop(String((await body()).key || ''));
      return { ok: true };
    },
    'PUT /api/settings/kube': async ({ body }) => {
      await store.setKubeSettings(await body());
      return ok(kube.refresh());
    },

    'PUT /api/vault/app': async ({ body }) => {
      const b = await body();
      return ok(store.setApp(b.key, b));
    },
    'DELETE /api/vault/app': async ({ body }) => ok(store.deleteApp((await body()).key)),
    'POST /api/vault/custom': async ({ body }) => ok(store.addCustom(await body())),
    'PUT /api/vault/custom': async ({ body }) => {
      const b = await body();
      return ok(store.updateCustom(b.id, b));
    },
    'DELETE /api/vault/custom': async ({ body }) => ok(store.deleteCustom((await body()).id)),

    'POST /api/servers': async ({ body }) => connections.add(await body()),
    'POST /api/servers/test': async ({ body }) => connections.test(await body()),
    'DELETE /api/servers': async ({ body }) => ok(connections.remove((await body()).conn)),

    'GET /api/images': async ({ query }) => ({ images: await manage(query.get('conn')).images() }),
    'GET /api/images/search': async ({ query }) => ({ results: await manage(query.get('conn')).search(query.get('term')) }),
    'GET /api/images/details': async ({ query }) => {
      const d = await manage(query.get('conn')).imageDetails(query.get('ref'));
      return store.settings.passwords === 'never' ? { ...d, env: d.env.filter((e) => !SECRET_NAME.test(e)) } : d;
    },
    'POST /api/images/pull': async ({ body }) => {
      const b = await body();
      return job(`Pull ${b.image}`, b.conn, 'images', (j) => manage(b.conn).pull(b.image, j));
    },
    'POST /api/images/remove': async ({ body }) => {
      const b = await body();
      return ok(manage(b.conn).removeImage(b.ref));
    },
    'POST /api/images/tag': async ({ body }) => {
      const b = await body();
      return ok(manage(b.conn).tag(b.ref, b.target));
    },
    'POST /api/images/prune': async ({ body }) => {
      const b = await body();
      return manage(b.conn).pruneImages(b.all === true);
    },
    'POST /api/images/store': async ({ body }) => {
      const b = await body();
      const m = manage(b.conn);
      return job(`Store ${b.ref}`, b.conn, 'archives', async (j) => m.save(b.ref, await archives.pathFor(String(b.ref)), j));
    },
    'GET /api/archives': async () => ({ dir: archives.dir, files: await archives.list() }),
    'POST /api/archives/load': async ({ body }) => {
      const b = await body();
      const file = archives.find(b.name);
      return job(`Load ${b.name}`, b.conn, 'images', (j) => manage(b.conn).load(file, j));
    },
    'POST /api/archives/remove': async ({ body }) => ok(archives.remove((await body()).name)),

    'GET /api/volumes': async ({ query }) => ({ volumes: await manage(query.get('conn')).volumes() }),
    'POST /api/volumes/create': async ({ body }) => {
      const b = await body();
      return ok(manage(b.conn).createVolume(b.name));
    },
    'POST /api/volumes/remove': async ({ body }) => {
      const b = await body();
      return ok(manage(b.conn).removeVolume(b.name));
    },
    'GET /api/networks': async ({ query }) => ({ networks: await manage(query.get('conn')).networks() }),
    'POST /api/networks/create': async ({ body }) => {
      const b = await body();
      return ok(manage(b.conn).createNetwork(b.name));
    },
    'POST /api/networks/remove': async ({ body }) => {
      const b = await body();
      return ok(manage(b.conn).removeNetwork(b.name));
    },

    'POST /api/containers/run': async ({ body }) => {
      const b = await body();
      const m = manage(b.conn);
      m.checkForm(b); // a typing mistake is reported in the form, not in the activity list
      return job(`Run ${b.name || b.image}`, b.conn, 'containers', (j) => m.run(b, j));
    },
    'POST /api/containers/remove': async ({ body }) => {
      const b = await body();
      await manage(b.conn).removeContainer(container(b.id), { force: true, volumes: b.volumes === true });
      if (String(b.conn).startsWith('srv-')) await connections.refresh(b.conn);
      return { ok: true };
    },
    'POST /api/containers/exec': async ({ body }) => {
      const b = await body();
      return manage(b.conn).exec(container(b.id), b.command);
    },
    'GET /api/containers/inspect': async ({ query }) => {
      const info = await manage(query.get('conn')).inspect(container(query.get('id')));
      if (store.settings.passwords !== 'show' && info.Config && info.Config.Env) info.Config.Env = info.Config.Env.map((e) => (SECRET_NAME.test(e) ? `${e.split('=')[0]}=(hidden)` : e));
      return info;
    },

    'GET /api/stacks': async () => {
      const { items } = await localContainers();
      return { stacks: await compose.list([...items, ...connections.snapshot().flatMap((s) => s.items)]) };
    },
    'GET /api/stacks/file': async ({ query }) => {
      const stack = await findStack(query.get('name'), query.get('conn'));
      const files = await compose.read(stack);
      return store.settings.passwords === 'never' && files.env ? { ...files, env: '', envHidden: true } : files;
    },
    'POST /api/stacks/save': async ({ body }) => ok(compose.save(await body(700000))),
    'POST /api/stacks/act': async ({ body }) => {
      const b = await body();
      const stack = await findStack(b.name, b.conn);
      return job(`${{ up: 'Start', update: 'Update', down: 'Remove' }[b.action] || b.action} ${b.name}`, b.conn, 'stacks', (j) => compose.act(stack, b.action, j));
    },
    'POST /api/stacks/forget': async ({ body }) => ok(compose.forget((await body()).name)),

    'GET /api/jobs': async ({ query }) => {
      const found = jobs.read(query.get('id'), Number(query.get('from')) || 0);
      if (!found) throw bad('That task is no longer in the list', 404);
      return found;
    },
    'POST /api/jobs/cancel': async ({ body }) => ({ ok: jobs.cancel((await body()).id) }),
  };

  return {
    // null: no such address. Throws an error with a status for everything that goes wrong.
    async handle(key, request) {
      if (open[key]) return open[key](request);
      if (!auth.allows(request.token)) throw bad('Please sign in', 401);
      return routes[key] ? routes[key](request) : null;
    },
    started() {
      kube.refresh().catch(() => {});
      connections.snapshot();
      if (process.env.PORTAL_SIGN_IN === '1') autostart.run().catch((e) => console.error('Autostart failed:', e));
    },
    stop() {
      jobs.cancelAll();
      kube.stopAllForwards();
      connections.closeAll();
    },
  };
}

module.exports = { createApi };
