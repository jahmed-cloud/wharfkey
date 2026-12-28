// Turns the raw state from the server into apps, logins and ports. No page code in here.

const ONE_SHOT = /migrat|init|seed|setup|bootstrap|provision/i;
const STOPPED_BY_SIGNAL = new Set([130, 137, 143]); // how a normal "stop" often ends

export const isOneShot = (c) => c.engine !== 'k8s' && c.state !== 'running' && c.exitCode === 0 && ONE_SHOT.test(c.service) && !c.published.length;
export const failed = (c) => c.state !== 'running' && Boolean(c.exitCode) && !STOPPED_BY_SIGNAL.has(c.exitCode);
// Something is still there to stop: also a container that is paused, or that keeps giving up.
const ON = new Set(['running', 'stopping', 'restarting', 'paused']);
export const isOn = (c) => (c.engine === 'k8s' ? c.desired > 0 : ON.has(c.state));
export const isUnhealthy = (c) => c.state === 'running' && c.health === 'unhealthy';

// Links may come from container labels, so only ever follow http(s).
export function safeUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? url : '';
  } catch {
    return '';
  }
}

export function hostOf(url) {
  try {
    const u = new URL(url);
    return u.host + (u.pathname === '/' ? '' : u.pathname);
  } catch {
    return url;
  }
}

export function buildApps(state) {
  const map = new Map();
  for (const c of state.items) {
    if (!map.has(c.group)) {
      map.set(c.group, {
        key: c.group, name: c.groupLabel, engine: c.engine, conn: c.conn, place: c.place, kind: c.groupKind, context: c.context, namespace: c.namespace,
        folder: c.workingDir || '', containers: [],
      });
    }
    map.get(c.group).containers.push(c);
  }
  const apps = [...map.values()];
  for (const app of apps) {
    app.containers.sort((a, b) => a.service.localeCompare(b.service));
    const core = app.containers.filter((c) => !isOneShot(c));
    app.total = core.length || app.containers.length;
    app.running = core.filter((c) => c.state === 'running').length;
    app.anyOn = app.containers.some(isOn);
    app.unhealthy = core.filter(isUnhealthy).length;
    const looping = core.some((c) => c.state === 'restarting');
    // Something is wrong with it now. One that was stopped long ago, with an error, is not.
    app.attention = looping || app.unhealthy > 0 || (app.anyOn && core.some(failed));
    if (looping) app.status = 'looping';
    else if (app.running === app.total) app.status = app.unhealthy ? 'unhealthy' : 'running';
    else if (core.some((c) => c.state === 'starting')) app.status = 'starting';
    else if (app.running) app.status = 'partial';
    else if (core.some((c) => c.state === 'paused')) app.status = 'paused';
    else app.status = app.containers.some((c) => failed(c)) ? 'error' : 'stopped';
    app.saved = state.vault[app.key] || null;
    app.addresses = addressesOf(app);
    app.url = primaryUrl(app);
    const main = app.addresses.find((a) => a.url === app.url);
    app.reach = main && app.anyOn ? main.reach || '' : '';
    app.logins = loginsOf(app);
    app.secrets = secretsOf(app);
    app.icon = (app.saved && app.saved.icon) || guessIcon(app);
    app.pinned = state.pins.includes(app.key);
    app.autostart = state.autostart.apps.includes(app.key);
  }
  return apps.sort((a, b) => b.pinned - a.pinned || a.name.localeCompare(b.name));
}

function addressesOf(app) {
  return app.containers.flatMap((c) => [
    ...c.published.map((p) => ({ ...p, url: safeUrl(p.url), service: c.service, container: c.name, on: c.state === 'running' })),
    ...(c.forwards || []).filter((f) => f.active).map((f) => ({ ...f.active, url: safeUrl(f.active.url), service: `${f.service}:${f.port}`, container: c.name, on: true, forwardKey: f.key })),
  ]);
}

function primaryUrl(app) {
  const saved = app.saved && safeUrl(app.saved.url);
  if (saved) return saved;
  const label = app.containers.map((c) => safeUrl(c.labelUrl)).find(Boolean);
  if (label) return label;
  const pages = app.addresses.filter((a) => a.url);
  return ((pages.find((a) => /front|web|ui|app|portal|dashboard/i.test(a.service)) || pages[0]) || { url: '' }).url;
}

const DATABASE = /^(PG|POSTGRES|MYSQL|MARIADB|MONGO|REDIS|MSSQL)/i;

// A database login belongs to the database port, not to the app's web page.
function whereToUse(app, l) {
  if (!l.database) return { url: app.url };
  const port = app.addresses.find((a) => !a.url && a.connection);
  return { url: '', address: port ? port.label : '' };
}

export function prettyLabel(label) {
  if (/^PG$/i.test(label)) return 'Postgres';
  return label.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (m) => m.toUpperCase());
}

// The same login is often set on several containers, sometimes without the user name. Show it once.
export function loginsOf(app) {
  const found = [];
  const all = app.containers.flatMap((c) => c.logins.map((l) => ({ ...l, from: [c.service] })));
  all.sort((a, b) => Boolean(b.user) - Boolean(a.user) || b.label.length - a.label.length);
  for (const l of all) {
    const same = found.find((f) => f.password === l.password && (f.user === l.user || !l.user));
    if (same) same.from = [...new Set([...same.from, ...l.from])];
    else found.push(l);
  }
  const rank = (l) => (DATABASE.test(l.label) ? 1 : 0);
  return found
    .sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label))
    .map((l) => ({ id: `${app.key}|${l.passwordKey}|${l.user}`, label: prettyLabel(l.label), user: l.user, password: l.password, token: l.kind === 'token', database: DATABASE.test(l.label), from: l.from }));
}

function secretsOf(app) {
  const seen = new Map();
  for (const c of app.containers) for (const s of c.secrets) seen.set(`${s.key}|${s.value}`, s);
  return [...seen.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function guessIcon(app) {
  const text = [app.name, ...app.containers.map((c) => `${c.service} ${c.image}`)].join(' ').toLowerCase();
  const single = app.containers.length === 1;
  const rules = [
    [/grafana|prometheus|kibana|metabase|superset/, 'chart'],
    [/keycloak|authentik|vault/, 'lock'],
    [/gitea|gitlab|jenkins|forgejo/, 'git'],
    [/minio|nextcloud/, 'drive'],
    [/agentsview|copilot/, 'message'],
    [/watchtower|portainer|getwud/, 'box'],
  ];
  for (const [re, name] of rules) if (re.test(text)) return name;
  if (single && /postgres|mysql|mariadb|mongo|redis|cockroach|mssql/.test(text)) return 'database';
  if (single && /mailpit|mailhog/.test(text)) return 'mail';
  if (app.engine === 'k8s') return 'cluster';
  return app.addresses.some((a) => a.url) ? 'globe' : 'box';
}

export function statusText(app) {
  switch (app.status) {
    case 'running': return app.total > 1 ? `Running (${app.total})` : 'Running';
    case 'partial': return `${app.running} of ${app.total} running`;
    case 'starting': return 'Starting';
    case 'unhealthy': return app.total > 1 ? `${app.unhealthy} of ${app.total} unhealthy` : 'Unhealthy';
    case 'looping': return 'Keeps restarting';
    case 'paused': return 'Paused';
    case 'error': return 'Stopped with an error';
    default: return 'Stopped';
  }
}

export function appMatches(app, words) {
  if (!words) return true;
  const saved = app.saved || {};
  return [app.name, app.folder, app.place, app.context, saved.url, saved.notes, saved.username,
    ...app.containers.flatMap((c) => [c.name, c.service, c.image]),
    ...app.addresses.map((a) => `${a.label} ${a.kind}`)].join(' ').toLowerCase().includes(words);
}

// Every login in one list: saved links, logins you saved on an app, and the ones found in containers.
export function allLogins(state, apps) {
  const rows = [];
  for (const app of apps) {
    const s = app.saved;
    if (s && (s.username || s.password || s.hasPassword)) rows.push({ id: `saved|${app.key}`, app: app.name, appKey: app.key, url: app.url, label: 'Saved by you', user: s.username, password: s.password, hasPassword: s.hasPassword });
    for (const l of app.logins) {
      if (s && s.username === l.user && s.password === l.password) continue;
      rows.push({ id: l.id, app: app.name, appKey: app.key, ...whereToUse(app, l), label: l.label, user: l.user, password: l.password, token: l.token });
    }
  }
  for (const link of state.custom) {
    if (link.username || link.password || link.hasPassword) rows.push({ id: `link|${link.id}`, app: link.name, link, url: safeUrl(link.url), label: 'Saved link', user: link.username, password: link.password, hasPassword: link.hasPassword });
  }
  return rows;
}

export function allPorts(apps) {
  return apps.flatMap((app) => app.addresses.map((a) => ({ ...a, app: app.name, appKey: app.key, server: String(app.conn).startsWith('srv-') ? app.place : '' })))
    .map((a) => ({ ...a, port: a.hostPort || Number((a.label.match(/:(\d+)$/) || [])[1]) || 0 }))
    .sort((a, b) => a.port - b.port || a.app.localeCompare(b.app));
}

export function linkGroups(links, pins, words) {
  const groups = new Map();
  const shown = links.filter((l) => !words || `${l.name} ${l.url} ${l.notes} ${l.username} ${l.category || ''}`.toLowerCase().includes(words));
  shown.sort((a, b) => pins.includes(`link:${b.id}`) - pins.includes(`link:${a.id}`) || a.name.localeCompare(b.name));
  for (const l of shown) {
    const name = l.category || '';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(l);
  }
  return [...groups].sort(([a], [b]) => (a === '') - (b === '') || a.localeCompare(b));
}
