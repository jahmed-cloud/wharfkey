'use strict';

// ---------------------------------------------------------------------------------------------
// Small helpers

const $ = (sel) => document.querySelector(sel);

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const P = (d, extra) => ['path', { d, ...extra }];
const ICONS = {
  // UI
  play: [P('M7 5l12 7-12 7z', { fill: 'currentColor' })],
  stop: [['rect', { x: 6, y: 6, width: 12, height: 12, rx: 1.5, fill: 'currentColor' }]],
  restart: [P('M4 12a8 8 0 1 0 2.4-5.7'), P('M4 4v4.5h4.5')],
  external: [P('M14 4h6v6'), P('M20 4l-9 9'), P('M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5')],
  copy: [['rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }], P('M5 15V6a2 2 0 0 1 2-2h8')],
  eye: [P('M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z'), ['circle', { cx: 12, cy: 12, r: 3 }]],
  eyeOff: [P('M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z'), P('M4 4l16 16')],
  edit: [P('M4 20h4L19 9l-4-4L4 16v4z'), P('M13.5 6.5l4 4')],
  logs: [P('M5 6h14M5 10.5h14M5 15h10M5 19.5h6')],
  trash: [P('M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13')],
  loader: [P('M12 3a9 9 0 1 0 9 9')],
  plus: [P('M12 5v14M5 12h14')],
  x: [P('M6 6l12 12M18 6L6 18')],
  plug: [P('M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0z'), P('M12 17v4')],
  // Generic app icons (also offered in the editor)
  globe: [['circle', { cx: 12, cy: 12, r: 9 }], P('M3 12h18'), P('M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z')],
  database: [['ellipse', { cx: 12, cy: 5.5, rx: 8, ry: 3 }], P('M4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13'), P('M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3')],
  server: [['rect', { x: 3, y: 3.5, width: 18, height: 7, rx: 2 }], ['rect', { x: 3, y: 13.5, width: 18, height: 7, rx: 2 }], P('M7 7h.01M7 17h.01')],
  box: [P('M21 8l-9-5-9 5v8l9 5 9-5z'), P('M3 8l9 5 9-5'), P('M12 13v8')],
  chart: [P('M4 20V11M10 20V5M16 20v-6M21 20H3')],
  lock: [['rect', { x: 5, y: 11, width: 14, height: 10, rx: 2 }], P('M8 11V7a4 4 0 0 1 8 0v4')],
  key: [['circle', { cx: 7.5, cy: 15.5, r: 4.5 }], P('M10.7 12.3L20 3M16.5 6.5l3 3M14 9l2 2')],
  mail: [['rect', { x: 3, y: 5, width: 18, height: 14, rx: 2 }], P('M3 7l9 6 9-6')],
  code: [P('M8 6l-6 6 6 6M16 6l6 6-6 6')],
  terminal: [P('M4 17l6-5-6-5M12 19h8')],
  git: [['circle', { cx: 6, cy: 5.5, r: 2.5 }], ['circle', { cx: 6, cy: 18.5, r: 2.5 }], ['circle', { cx: 18, cy: 7.5, r: 2.5 }], P('M6 8v8M18 10c0 4.5-6 3.5-11 6.5')],
  cloud: [P('M7 18.5a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.5 1.5 3.8 3.8 0 0 1-.4 7.5z')],
  book: [P('M4 5a2 2 0 0 1 2-2h14v15H6a2 2 0 0 0-2 2z'), P('M4 20a2 2 0 0 0 2 2h14v-4')],
  sliders: [P('M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1'), ['circle', { cx: 15, cy: 6, r: 2 }], ['circle', { cx: 9, cy: 12, r: 2 }], ['circle', { cx: 17, cy: 18, r: 2 }]],
  user: [['circle', { cx: 12, cy: 8, r: 4 }], P('M4 21a8 8 0 0 1 16 0')],
  shield: [P('M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z')],
  folder: [P('M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z')],
  link: [P('M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1'), P('M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1')],
  cluster: [P('M12 2.5l8.5 4.8v9.4L12 21.5l-8.5-4.8V7.3z'), ['circle', { cx: 12, cy: 12, r: 3 }], P('M12 6v3M12 15v3M6.8 9l2.6 1.5M14.6 13.5l2.6 1.5M6.8 15l2.6-1.5M14.6 10.5l2.6-1.5')],
  drive: [P('M3 13l3-8h12l3 8'), ['rect', { x: 3, y: 13, width: 18, height: 7, rx: 2 }], P('M7 16.5h.01M11 16.5h.01')],
  message: [P('M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z')],
  bug: [['rect', { x: 8, y: 7, width: 8, height: 13, rx: 4 }], P('M12 7V4M9.5 4.5L11 7M14.5 4.5L13 7M4 11h4M16 11h4M4 16.5h4M16 16.5h4')],
  star: [P('M12 3l2.8 5.8 6.2.9-4.5 4.4 1 6.2L12 17.4l-5.5 2.9 1-6.2L3 9.7l6.2-.9z')],
  home: [P('M3 11l9-8 9 8'), P('M5 9.5V20h14V9.5'), P('M10 20v-6h4v6')],
  flask: [P('M9 3h6M10 3v6L4.3 18.6A1.6 1.6 0 0 0 5.7 21h12.6a1.6 1.6 0 0 0 1.4-2.4L14 9V3'), P('M7 15h10')],
};
const APP_ICONS = ['globe', 'database', 'server', 'box', 'cluster', 'chart', 'lock', 'key', 'shield', 'user', 'mail', 'message',
  'code', 'terminal', 'git', 'cloud', 'drive', 'folder', 'book', 'sliders', 'bug', 'flask', 'home', 'star', 'link'];

function icon(name, cls) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (cls) svg.setAttribute('class', cls);
  for (const [tag, attrs] of ICONS[name] || ICONS.link) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.append(el);
  }
  return svg;
}

function iconBtn(name, title, onclick, cls = '') {
  return h('button', { class: `icon-btn ${cls}`, title, 'aria-label': title, onclick }, icon(name));
}

function tone(text) {
  let n = 0;
  for (const ch of String(text)) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return `tone-${n % 6}`;
}

function appTile(name, iconName, size = '') {
  return h('span', { class: `app-icon ${tone(name)} ${size}` }, icon(iconName));
}

function toast(msg, isError = false) {
  const el = h('div', { class: `toast${isError ? ' error' : ''}`, text: msg });
  $('#toasts').append(el);
  setTimeout(() => el.remove(), isError ? 9000 : 2500);
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'X-Portal': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

async function copy(text, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied`);
  } catch {
    toast('Could not copy', true);
  }
}

function since(unixSeconds) {
  if (!unixSeconds) return '';
  const s = Math.max(0, Math.floor(Date.now() / 1000 - unixSeconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

const ENGINE_LABEL = { podman: 'Podman', docker: 'Docker', k8s: 'Kubernetes' };

// ---------------------------------------------------------------------------------------------
// State

let data = null;
const revealed = new Set();
const openDetails = new Set();
const busy = new Map(); // key -> action
let pollTimer = null;
let filter = '';

const ONE_SHOT = /migrat|init|seed|setup|bootstrap|provision/i;
const isOneShot = (c) => c.engine !== 'k8s' && c.state !== 'running' && c.exitCode === 0 && ONE_SHOT.test(c.service) && !c.published.length;

function buildGroups(items) {
  const map = new Map();
  for (const c of items) {
    if (!map.has(c.group)) {
      map.set(c.group, {
        key: c.group, label: c.groupLabel, engine: c.engine, kind: c.groupKind, sub: c.groupSub || '',
        context: c.context, namespace: c.namespace, containers: [], pod: c.pod, workingDir: c.workingDir || '',
      });
    }
    map.get(c.group).containers.push(c);
  }
  for (const g of map.values()) {
    g.containers.sort((a, b) => a.service.localeCompare(b.service));
    const core = g.containers.filter((c) => !isOneShot(c));
    g.total = core.length || g.containers.length;
    g.running = core.filter((c) => c.state === 'running').length;
    const starting = core.some((c) => c.state === 'starting');
    g.status = g.running === g.total ? 'running' : g.running || starting ? 'partial' : 'stopped';
    if (g.running === 0 && g.containers.some((c) => c.exitCode && !isOneShot(c))) g.status = 'error';
    g.primaryUrl = primaryUrl(g);
    g.icon = (data.vault[g.key] && data.vault[g.key].icon) || guessIcon(g);
  }
  const engineRank = { podman: 0, docker: 1, k8s: 2 };
  return [...map.values()].sort((a, b) => {
    const rank = (g) => (g.status === 'running' ? 0 : g.status === 'partial' ? 1 : 2);
    return rank(a) - rank(b) || engineRank[a.engine] - engineRank[b.engine] || a.label.localeCompare(b.label);
  });
}

function guessIcon(g) {
  const text = [g.label, ...g.containers.map((c) => `${c.service} ${c.image}`)].join(' ').toLowerCase();
  if (g.containers.length === 1 || g.engine !== 'k8s') {
    const rules = [
      [/grafana|prometheus|kibana|metabase|superset|dashboard/, 'chart'],
      [/keycloak|authentik|vault|oauth|auth/, 'lock'],
      [/mailpit|mailhog|smtp|mail/, 'mail'],
      [/gitea|gitlab|jenkins|forgejo/, 'git'],
      [/minio|s3|storage|nextcloud/, 'drive'],
      [/agentsview|copilot|agent/, 'message'],
      [/wud|watchtower|portainer|update/, 'box'],
    ];
    for (const [re, name] of rules) if (re.test(text)) return name;
    if (g.containers.length === 1 && /postgres|mysql|mariadb|mongo|redis|cockroach|mssql/.test(text)) return 'database';
  }
  if (g.engine === 'k8s') return 'cluster';
  if (g.containers.some((c) => c.published.some((p) => p.url))) return 'globe';
  return 'box';
}

function primaryUrl(g) {
  const saved = data.vault[g.key];
  if (saved && saved.url) return saved.url;
  for (const c of g.containers) if (c.labelUrl) return c.labelUrl;
  const http = g.containers.flatMap((c) => [
    ...c.published.filter((p) => p.url).map((p) => ({ c, p })),
    ...(c.forwards || []).filter((f) => f.active && f.active.url).map((f) => ({ c, p: f.active })),
  ]);
  const pick = http.find(({ c }) => /front|web|ui|app|portal|dashboard/i.test(c.service)) || http[0];
  return pick ? pick.p.url : '';
}

function matches(g) {
  if (!filter) return true;
  const saved = data.vault[g.key] || {};
  const hay = [
    g.label, g.sub, g.workingDir, ENGINE_LABEL[g.engine], saved.url, saved.notes, saved.username,
    ...g.containers.flatMap((c) => [c.name, c.service, c.image, ...c.published.map((p) => `${p.hostPort} ${p.label} ${p.kind}`)]),
  ].join(' ').toLowerCase();
  return hay.includes(filter);
}

// ---------------------------------------------------------------------------------------------
// Rendering pieces

function secretValue(id, value, what = 'Password') {
  const shown = revealed.has(id);
  return h('span', { class: 'val' },
    h('code', { class: shown ? '' : 'masked', title: shown ? value : '' }, shown ? value : '••••••••'),
    iconBtn(shown ? 'eyeOff' : 'eye', shown ? 'Hide' : 'Show', () => {
      if (revealed.has(id)) revealed.delete(id);
      else revealed.add(id);
      render();
    }),
    iconBtn('copy', `Copy ${what.toLowerCase()}`, () => copy(value, what)),
  );
}

function plainValue(value, what = 'Value') {
  return h('span', { class: 'val' },
    h('code', { title: value }, value),
    iconBtn('copy', `Copy ${what.toLowerCase()}`, () => copy(value, what)),
  );
}

function linkValue(url) {
  return h('span', { class: 'val' },
    h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', title: url }, url),
    iconBtn('copy', 'Copy URL', () => copy(url, 'URL')),
  );
}

function credRows(entry, secretId) {
  const rows = [];
  if (entry.url) rows.push(h('span', { class: 'k' }, 'URL'), linkValue(entry.url));
  if (entry.username) rows.push(h('span', { class: 'k' }, 'ID'), plainValue(entry.username, 'ID'));
  if (entry.password) rows.push(h('span', { class: 'k' }, 'Password'), secretValue(secretId, entry.password));
  return rows;
}

function detectedLogins(g) {
  const seen = new Map();
  for (const c of g.containers) {
    for (const l of c.logins) {
      const k = `${l.label}|${l.user}|${l.password}`;
      if (!seen.has(k)) seen.set(k, { ...l, from: [] });
      seen.get(k).from.push(c.service);
    }
  }
  return [...seen.values()];
}

function detectedSecrets(g) {
  const seen = new Map();
  for (const c of g.containers) for (const s of c.secrets) if (!seen.has(`${s.key}|${s.value}`)) seen.set(`${s.key}|${s.value}`, s);
  return [...seen.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function loginsBlock(g) {
  const saved = data.vault[g.key];
  const detected = detectedLogins(g);
  const secrets = detectedSecrets(g);
  const parts = [];

  if (saved && (saved.url || saved.username || saved.password || saved.notes)) {
    const rows = credRows(saved, `saved:${g.key}`);
    parts.push(h('div', { class: 'cred-group' },
      h('div', { class: 'cred-label' }, 'Saved login', h('small', {}, 'you added this')),
      rows.length ? h('div', { class: 'creds' }, rows) : null,
      saved.notes ? h('div', { class: 'notes' }, saved.notes) : null,
    ));
  }

  for (const l of detected) {
    const id = `det:${g.key}:${l.passwordKey}:${l.user}:${l.from[0]}`;
    const rows = [];
    if (l.user) rows.push(h('span', { class: 'k', title: l.userKey }, /EMAIL/i.test(l.userKey) ? 'Email' : 'ID'), plainValue(l.user, 'ID'));
    rows.push(h('span', { class: 'k', title: l.passwordKey }, l.kind === 'token' ? 'Token' : 'Password'), secretValue(id, l.password, l.kind === 'token' ? 'Token' : 'Password'));
    const where = g.engine === 'k8s' ? 'pod settings' : 'container settings';
    const fromText = g.containers.length > 1 ? `${where} of ${[...new Set(l.from)].join(', ')}` : `from ${where}`;
    parts.push(h('div', { class: 'cred-group' },
      h('div', { class: 'cred-label' }, l.label.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (m) => m.toUpperCase()), h('small', {}, fromText)),
      h('div', { class: 'creds' }, rows),
    ));
  }

  if (!parts.length) {
    parts.push(h('div', { class: 'cred-group' },
      h('span', { class: 'k' }, 'No login found in the settings. '),
      h('button', { class: 'btn small ghost', onclick: () => openAppEditor(g) }, 'Save a login'),
    ));
  }

  if (secrets.length) {
    const detKey = `secrets:${g.key}`;
    const det = h('details', { class: 'secrets', open: openDetails.has(detKey) },
      h('summary', {}, `${secrets.length} other secret${secrets.length > 1 ? 's' : ''} in the settings`),
      h('div', { class: 'creds' }, secrets.flatMap((s) => [h('span', { class: 'k' }, s.key), secretValue(`sec:${g.key}:${s.key}`, s.value, s.key)])),
    );
    det.addEventListener('toggle', () => (det.open ? openDetails.add(detKey) : openDetails.delete(detKey)));
    parts.push(h('div', { class: 'cred-group' }, det));
  }

  return h('div', { class: 'block' }, h('div', { class: 'block-title' }, 'Logins'), parts);
}

function portChip(p, running) {
  const warn = [];
  if (p.lanExposed) warn.push(h('span', { class: 'tag warn', title: `Published on ${p.hostIp}: other machines on your network can reach it` }, 'LAN'));
  if (p.sharedWith && p.sharedWith.length) warn.push(h('span', { class: 'tag bad', title: `Host port ${p.hostPort} is also used by ${p.sharedWith.join(', ')}. Only one of them can run at a time.` }, 'port clash'));
  const note = p.note ? `\n${p.note}` : '';
  if (p.url) {
    return [h('a', {
      class: `chip http${running ? '' : ' dim'}`, href: p.url, target: '_blank', rel: 'noopener noreferrer',
      title: `${p.url}${p.containerPort ? `  (container port ${p.containerPort}/${p.protocol})` : ''}${note}${running ? '' : '\nNot running right now'}`,
    }, p.label, icon('external')), ...warn];
  }
  const masked = (p.connection || '').replace(/:\/\/([^:@/]*):[^@]*@/, '://$1:•••@');
  return [h('span', { class: `chip${running ? '' : ' dim'}`, title: masked + note },
    h('span', { class: 'kind' }, p.kind), p.label,
    iconBtn('copy', `Copy ${p.kind} connection string`, () => copy(p.connection, 'Connection string')),
  ), ...warn];
}

function forwardChips(c) {
  const chips = [];
  for (const f of c.forwards || []) {
    const name = `${f.service}:${f.port}`;
    if (f.active) {
      chips.push(...portChip({ ...f.active, note: `Port-forward to service ${name}` }, true));
      chips.push(iconBtn('x', `Stop forwarding ${name}`, () => stopForward(f.key)));
    } else {
      const b = busy.get(`fwd:${f.key}`);
      chips.push(h('button', {
        class: 'chip fwd', disabled: Boolean(b) || c.state === 'stopped',
        title: f.error ? `Last forward stopped: ${f.error}` : `Open service ${name} on a localhost port (kubectl port-forward)`,
        onclick: () => startForward(c, f),
      }, b ? icon('loader', 'spin') : icon('plug'), name));
    }
  }
  return chips;
}

function portChips(c) {
  const running = c.state === 'running';
  const chips = c.published.flatMap((p) => portChip(p, running));
  chips.push(...forwardChips(c));
  for (const ip of c.internal) chips.push(h('span', { class: 'chip internal', title: 'Not published to the host: only other containers in the same network can reach it' }, `${ip} internal`));
  if (!chips.length) chips.push(h('span', { class: 'chip internal' }, 'no ports'));
  return chips;
}

function itemRef(c) {
  if (c.engine === 'podman') return { engine: 'podman', name: c.name };
  if (c.engine === 'docker') return { engine: 'docker', id: c.id };
  return { engine: 'k8s', context: c.context, namespace: c.namespace, kind: c.kind, name: c.name };
}

function containerRow(g, c) {
  const key = `item:${c.engine}:${c.id}`;
  const b = busy.get(key) || busy.get(`group:${g.key}`);
  const running = c.state === 'running';
  const stopped = c.engine === 'k8s' ? c.desired === 0 : !running;
  const oneShot = isOneShot(c);
  let stateText;
  if (c.engine === 'k8s') stateText = c.desired === 0 ? 'scaled to 0' : `${c.ready}/${c.desired} ready`;
  else stateText = running ? `up ${since(c.startedAt)}` : c.state + (c.exitCode ? ` (exit ${c.exitCode})` : '');
  if (oneShot) stateText = 'one-off job, finished';
  if (c.health) stateText += ` · ${c.health}`;
  const kindText = c.engine === 'k8s' ? ` · ${c.kind}` : '';
  const dotClass = running ? (c.health === 'unhealthy' ? 'error' : 'running') : c.state === 'starting' ? 'partial' : c.exitCode && !oneShot ? 'error' : '';
  const ref = itemRef(c);
  const doIt = (action, verb) => act(key, { ...ref, scope: 'item', action }, `${verb} ${c.service}`);

  return h('div', { class: 'row' },
    h('span', { class: `dot ${dotClass}`, title: c.state }),
    h('div', { class: 'name' },
      h('b', { title: c.name }, c.service),
      h('small', { title: `${c.image}\n${c.name}` }, `${stateText}${kindText} · ${c.image.replace(/(^|, )(docker\.io\/(library\/)?|localhost\/)/g, '$1')}`),
    ),
    h('div', { class: 'ports' }, portChips(c)),
    h('div', { class: 'row-actions' },
      b !== undefined
        ? h('button', { class: 'icon-btn', disabled: true, title: 'Working…' }, icon('loader', 'spin'))
        : stopped
          ? iconBtn('play', c.engine === 'k8s' ? `Scale ${c.service} back up` : `Start ${c.service}`, () => doIt('start', 'Started'), 'go')
          : iconBtn('stop', c.engine === 'k8s' ? `Scale ${c.service} to 0` : `Stop ${c.service}`, () => doIt('stop', 'Stopped'), 'stop'),
      iconBtn('restart', `Restart ${c.service}`, () => doIt('restart', 'Restarted')),
      iconBtn('logs', `Logs of ${c.service}`, () => openLogs(c)),
    ),
  );
}

function groupCard(g) {
  const key = `group:${g.key}`;
  const b = busy.get(key);
  const isK8s = g.engine === 'k8s';
  const anyRunning = g.containers.some((c) => (isK8s ? c.desired > 0 : c.state === 'running'));
  const allRunning = g.status === 'running';
  const isSingle = g.containers.length === 1 && !isK8s;

  let sub;
  if (isK8s) sub = `namespace in ${g.sub}`;
  else if (isSingle) sub = g.containers[0].image;
  else sub = g.workingDir || (g.pod ? `pod ${g.pod}` : '');

  const done = { start: 'Started', stop: 'Stopped', restart: 'Restarted' };
  const groupRef = isK8s
    ? { engine: 'k8s', context: g.context, namespace: g.namespace }
    : { engine: g.engine, group: g.key };
  const btn = (label, iconName, action, cls) => h('button', {
    class: `btn small ${cls}`,
    disabled: b !== undefined,
    onclick: () => act(key, { ...groupRef, scope: 'group', action }, `${done[action]} ${g.label}`),
  }, b === action ? icon('loader', 'spin') : icon(iconName), label);

  const actions = [];
  if (g.primaryUrl) actions.push(h('a', { class: `btn small ${g.running ? 'primary' : 'ghost'}`, href: g.primaryUrl, target: '_blank', rel: 'noopener noreferrer', title: g.primaryUrl }, icon('external'), 'Open'));
  if (!allRunning) actions.push(btn('Start', 'play', 'start', 'go'));
  if (anyRunning) actions.push(btn('Stop', 'stop', 'stop', 'stop'));
  if (anyRunning) actions.push(btn('Restart', 'restart', 'restart', 'ghost'));
  actions.push(iconBtn('edit', 'Edit saved URL, login, notes and icon', () => openAppEditor(g)));
  if (g.workingDir) actions.push(iconBtn('folder', `Copy folder path: ${g.workingDir}`, () => copy(g.workingDir, 'Folder path')));

  const countTag = isSingle
    ? h('span', { class: `tag ${allRunning ? 'ok' : ''}` }, allRunning ? 'running' : g.containers[0].state)
    : h('span', { class: `tag ${allRunning ? 'ok' : g.status === 'partial' ? 'warn' : ''}` }, `${g.running}/${g.total} running`);

  return h('article', { class: 'card' },
    h('div', { class: 'card-head' },
      h('span', { class: 'tile-wrap' }, appTile(g.label, g.icon), h('span', { class: `dot badge ${g.status === 'stopped' ? '' : g.status}` })),
      h('div', { class: 'card-title' },
        h('h3', {}, g.label, ' ', countTag, ' ', h('span', { class: `tag engine ${g.engine}` }, ENGINE_LABEL[g.engine])),
        sub ? h('span', { class: 'sub', title: sub }, sub) : null,
      ),
      h('div', { class: 'card-actions' }, actions),
    ),
    loginsBlock(g),
    h('div', { class: 'rows' }, g.containers.map((c) => containerRow(g, c))),
  );
}

function customCard(item) {
  const rows = credRows(item, `custom:${item.id}`);
  const reach = item.reach === 'up' ? 'running' : item.reach === 'down' ? 'off' : '';
  let host = '';
  try {
    host = item.url ? new URL(item.url).host : '';
  } catch {
    host = item.url;
  }
  return h('article', { class: 'card link-card' },
    h('div', { class: 'card-head' },
      h('span', { class: 'tile-wrap' }, appTile(item.name, item.icon || 'link'),
        reach ? h('span', { class: `dot badge ${reach}`, title: item.reach === 'up' ? 'Answering' : 'Not answering' }) : null),
      h('div', { class: 'card-title' }, h('h3', {}, item.name), host ? h('span', { class: 'sub' }, host) : null),
      h('div', { class: 'card-actions' },
        item.url ? h('a', { class: 'btn small primary', href: item.url, target: '_blank', rel: 'noopener noreferrer' }, icon('external'), 'Open') : null,
        iconBtn('edit', 'Edit', () => openCustomEditor(item)),
      ),
    ),
    rows.length || item.notes
      ? h('div', { class: 'block' }, rows.length ? h('div', { class: 'creds' }, rows) : null, item.notes ? h('div', { class: 'notes' }, item.notes) : null)
      : null,
  );
}

function addTile() {
  return h('button', { class: 'card add-tile', onclick: () => openCustomEditor(null) },
    h('span', { class: 'add-plus' }, icon('plus')),
    h('span', {}, h('b', {}, 'Add a link'), h('small', {}, 'URL, ID, password and an icon')),
  );
}

// ---------------------------------------------------------------------------------------------
// Sources

function sourceChip(dotClass, title, text, tip) {
  return h('button', { class: 'source', title: tip || '', onclick: openSources },
    h('span', { class: `dot ${dotClass}` }), h('b', {}, title), h('span', {}, text));
}

function renderSources() {
  const el = $('#sources');
  if (!data) return el.replaceChildren();
  const p = data.podman;
  const d = data.docker;
  const k = data.kube;
  const chips = [];

  if (!p.installed) chips.push(sourceChip('', 'Podman', 'not installed'));
  else if (!p.ok) chips.push(sourceChip('error', 'Podman', p.machine && p.machine.state !== 'running' ? `machine ${p.machine.state}` : 'not answering', p.error));
  else chips.push(sourceChip('running', 'Podman', `${p.count} container${p.count === 1 ? '' : 's'}`));

  if (d.available && d.isPodman) chips.push(sourceChip('', 'Docker', 'API served by Podman (shown above)', d.endpoint));
  else if (d.available) chips.push(sourceChip(d.ok ? 'running' : 'error', 'Docker', d.ok ? `${d.count} container${d.count === 1 ? '' : 's'}` : d.error || 'error', `${d.name || ''} ${d.version || ''} · ${d.endpoint}`));
  else chips.push(sourceChip('', 'Docker', 'not running or not installed', d.endpoint));

  if (k.installed === false) chips.push(sourceChip('', 'Kubernetes', 'kubectl not installed'));
  else if (k.installed === null || k.loading) chips.push(sourceChip('partial', 'Kubernetes', 'checking…'));
  else {
    const on = k.contexts.filter((c) => c.enabled);
    const errs = on.filter((c) => c.error);
    const off = k.contexts.length - on.length;
    let text = !k.contexts.length ? 'no clusters configured' : !on.length ? 'no context switched on' : `${k.count} workload${k.count === 1 ? '' : 's'} in ${on.length} context${on.length === 1 ? '' : 's'}`;
    if (off) text += ` · ${off} off`;
    chips.push(sourceChip(errs.length ? 'error' : on.length ? 'running' : '', 'Kubernetes', text, errs.map((c) => `${c.name}: ${c.error}`).join('\n')));
  }
  el.replaceChildren(...chips);
}

function openSources() {
  if (!data) return;
  const k = data.kube;
  const d = data.docker;
  const p = data.podman;
  const body = $('#sources-body');
  const rows = [];

  rows.push(h('div', { class: 'src-block' },
    h('div', { class: 'src-head' }, h('span', { class: `dot ${p.ok ? 'running' : ''}` }), h('b', {}, 'Podman')),
    h('p', {}, !p.installed ? 'podman is not installed.' : p.ok ? `Podman machine running, ${p.count} containers.` : `Not answering: ${p.error}`),
  ));

  rows.push(h('div', { class: 'src-block' },
    h('div', { class: 'src-head' }, h('span', { class: `dot ${d.available && !d.isPodman ? 'running' : ''}` }), h('b', {}, 'Docker')),
    h('p', {}, d.available
      ? d.isPodman ? `The Docker API at ${d.endpoint} is served by Podman, so those containers are listed once, under Podman.` : `${d.name || 'Docker'} ${d.version} at ${d.endpoint}.`
      : `Nothing answers at ${d.endpoint}. Install and start Docker Desktop or Rancher Desktop and it shows up here automatically. For another engine, set DOCKER_HOST (npipe:// or tcp:// without TLS) before starting the portal.`),
  ));

  const ctxRows = (k.contexts || []).map((c) => h('label', { class: 'ctx' },
    h('input', { type: 'checkbox', 'data-ctx': c.name, checked: c.enabled }),
    h('span', { class: 'ctx-name' }, h('b', {}, c.name), c.name === k.current ? h('span', { class: 'tag' }, 'current') : null,
      h('span', { class: `tag ${c.local ? 'ok' : 'warn'}` }, c.local ? 'local' : 'remote')),
    h('small', {}, c.server || ''),
    c.error ? h('small', { class: 'err' }, c.error) : null,
  ));
  rows.push(h('div', { class: 'src-block' },
    h('div', { class: 'src-head' }, h('span', { class: `dot ${k.installed && k.contexts.some((c) => c.enabled) ? 'running' : ''}` }), h('b', {}, 'Kubernetes'),
      k.version ? h('small', {}, `kubectl ${k.version}`) : null),
    k.installed === false
      ? h('p', {}, 'kubectl is not installed. Install it (for example winget install Kubernetes.kubectl) and a local cluster such as kind, k3d, minikube or the one in Docker Desktop. The portal picks it up within a minute.')
      : !k.contexts.length
        ? h('p', {}, 'kubectl is installed but has no clusters in its config yet.')
        : [
          h('p', {}, 'Contexts the portal reads. Local clusters are on by default. Remote clusters (AKS, EKS, …) stay off unless you tick them: Stop scales their Deployments and StatefulSets to 0.'),
          h('div', { class: 'ctx-list' }, ctxRows),
        ],
    k.installed ? h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'show-system-ns', checked: k.showSystemNamespaces }), 'Show system namespaces (kube-system, …)') : null,
  ));

  body.replaceChildren(...rows);
  $('#sources-dialog').showModal();
}

$('#sources-close').addEventListener('click', () => $('#sources-dialog').close());
$('#sources-save').addEventListener('click', async () => {
  const contexts = {};
  for (const cb of document.querySelectorAll('#sources-body input[data-ctx]')) contexts[cb.dataset.ctx] = cb.checked;
  const sys = $('#show-system-ns');
  const turnedOnRemote = (data.kube.contexts || []).filter((c) => !c.local && !c.enabled && contexts[c.name]);
  if (turnedOnRemote.length && !confirm(`Read ${turnedOnRemote.map((c) => c.name).join(', ')}? Stop and Start there change real workloads.`)) return;
  const btn = $('#sources-save');
  btn.disabled = true;
  try {
    await api('PUT', '/api/settings/kube', { contexts, ...(sys ? { showSystemNamespaces: sys.checked } : {}) });
    $('#sources-dialog').close();
    toast('Sources saved');
    await load();
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------------------------------------
// Machine + page

function renderMachine() {
  const el = $('#machine');
  el.replaceChildren();
  const m = data && data.podman ? data.podman.machine : null;
  if (!m || !data.podman.installed) return;
  const running = data.podman.ok;
  const label = running ? 'Podman running' : m.state === 'running' ? 'Podman not answering' : `Podman ${m.state || 'unknown'}`;
  el.append(h('span', { class: `dot ${running ? 'running' : m.state === 'running' ? 'error' : ''}` }), h('span', {}, label));
  if (running) {
    el.append(h('button', {
      class: 'btn small ghost', disabled: busy.has('machine'), title: 'Stop the Podman machine (stops every Podman container)',
      onclick: () => {
        if (confirm('Stop the Podman machine? Every Podman container will stop.')) machine('stop');
      },
    }, busy.get('machine') ? icon('loader', 'spin') : null, 'Stop Podman'));
  }
}

function render() {
  renderMachine();
  renderSources();
  if (!data) return;
  const banner = $('#banner');

  if (data.podman.installed && !data.podman.ok) {
    const working = busy.has('machine');
    const state = data.podman.machine && data.podman.machine.state;
    // "running" but refusing connections: only a stop + start brings the connection back.
    const stuck = state === 'running';
    banner.hidden = false;
    banner.replaceChildren(
      h('span', {}, stuck
        ? 'The Podman machine says it is running but does not answer (this often happens after sleep). Restart it to reconnect.'
        : state && state !== 'unknown'
          ? `The Podman machine is ${state}. Start it to see and run your Podman containers.`
          : `Podman is not answering: ${data.podman.error}`),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn primary', disabled: working, onclick: () => machine(stuck ? 'restart' : 'start') },
        working ? icon('loader', 'spin') : icon(stuck ? 'restart' : 'play'),
        working ? 'Working… (up to a minute)' : stuck ? 'Restart Podman' : 'Start Podman'),
    );
  } else banner.hidden = true;

  const groups = buildGroups(data.items);
  const shown = groups.filter(matches);
  const containers = data.items.filter((c) => c.engine !== 'k8s');
  const running = containers.filter((c) => c.state === 'running').length;
  $('#summary').replaceChildren(
    h('span', {}, h('b', {}, running), ' running'),
    h('span', {}, h('b', {}, containers.length - running), ' stopped'),
    h('span', {}, h('b', {}, groups.length), ' apps'),
    h('span', {}, h('b', {}, data.custom.length), ' saved links'),
  );
  $('#apps').replaceChildren(...(shown.length ? shown.map(groupCard) : [h('div', { class: 'empty' }, filter ? 'Nothing matches the filter.' : 'No containers or workloads found yet.')]));

  const custom = data.custom.filter((c) => !filter || `${c.name} ${c.url} ${c.notes} ${c.username}`.toLowerCase().includes(filter));
  $('#custom').replaceChildren(...custom.map(customCard), ...(filter ? [] : [addTile()]));
}

// ---------------------------------------------------------------------------------------------
// Data + actions

async function load() {
  try {
    data = await api('GET', '/api/state');
  } catch (e) {
    data = null;
    const banner = $('#banner');
    banner.hidden = false;
    banner.replaceChildren(h('span', {}, `Portal server not reachable (${e.message}). Start it with Start-Portal.ps1.`));
    return;
  }
  render();
}

function schedule() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (!document.hidden && !document.querySelector('dialog[open]')) await load();
    schedule();
  }, 5000);
}

async function act(key, body, okText) {
  busy.set(key, body.action);
  render();
  try {
    await api('POST', '/api/action', body);
    toast(okText);
  } catch (e) {
    toast(e.message, true);
  } finally {
    busy.delete(key);
    await load();
  }
}

async function machine(action) {
  busy.set('machine', action);
  render();
  try {
    await api('POST', `/api/machine/${action}`);
    toast(`Podman machine ${{ start: 'started', stop: 'stopped', restart: 'restarted' }[action]}`);
  } catch (e) {
    toast(e.message, true);
  } finally {
    busy.delete('machine');
    await load();
  }
}

async function startForward(c, f) {
  busy.set(`fwd:${f.key}`, 'start');
  render();
  try {
    const r = await api('POST', '/api/k8s/forward', { context: c.context, namespace: c.namespace, service: f.service, port: f.port });
    toast(`${f.service}:${f.port} is on localhost:${r.localPort}`);
  } catch (e) {
    toast(e.message, true);
  } finally {
    busy.delete(`fwd:${f.key}`);
    await load();
  }
}

async function stopForward(key) {
  try {
    await api('POST', '/api/k8s/forward/stop', { key });
  } catch (e) {
    toast(e.message, true);
  }
  await load();
}

// ---------------------------------------------------------------------------------------------
// Editor dialog (saved logins for apps, and your own links)

let editing = null; // { mode: 'app'|'custom'|'new', key?, item? }
const field = (n) => $('#editor-form').elements.namedItem(n); // form.name is the form's own name attribute
let chosenIcon = '';

function renderIconGrid(selected, fallback) {
  chosenIcon = selected || '';
  const grid = $('#icon-grid');
  const pick = (name) => {
    chosenIcon = name;
    renderIconGrid(name, fallback);
  };
  grid.replaceChildren(...APP_ICONS.map((name) => {
    const on = (chosenIcon || fallback) === name;
    return h('button', {
      type: 'button', role: 'radio', 'aria-checked': on ? 'true' : 'false', 'aria-label': name, title: name,
      class: `icon-choice${on ? ' on' : ''}`, onclick: () => pick(name),
    }, icon(name));
  }));
}

function fillEditor({ title, name, entry, showName, canDelete, fallbackIcon }) {
  $('#editor-title').textContent = title;
  $('#editor-name-row').hidden = !showName;
  field('name').value = name || '';
  field('url').value = entry.url || '';
  field('username').value = entry.username || '';
  field('password').value = entry.password || '';
  field('notes').value = entry.notes || '';
  renderIconGrid(entry.icon || '', fallbackIcon);
  $('#editor-delete').hidden = !canDelete;
  $('#editor').showModal();
  (showName && !name ? field('name') : field('url')).focus();
}

function openAppEditor(g) {
  const saved = data.vault[g.key];
  const firstLogin = detectedLogins(g)[0];
  editing = { mode: 'app', key: g.key };
  fillEditor({
    title: `${g.label}: saved URL, login and icon`,
    entry: saved || { url: g.primaryUrl, username: firstLogin ? firstLogin.user : '', password: firstLogin ? firstLogin.password : '' },
    showName: false,
    canDelete: Boolean(saved),
    fallbackIcon: guessIcon(g),
  });
}

function openCustomEditor(item, prefill) {
  editing = item ? { mode: 'custom', item } : { mode: 'new' };
  fillEditor({
    title: item ? `Edit ${item.name}` : 'Add a link',
    name: item ? item.name : (prefill && prefill.name) || '',
    entry: item || prefill || {},
    showName: true,
    canDelete: Boolean(item),
    fallbackIcon: 'link',
  });
}

$('#editor-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const body = {
    name: field('name').value.trim(),
    url: field('url').value.trim(),
    username: field('username').value,
    password: field('password').value,
    notes: field('notes').value,
    icon: chosenIcon,
  };
  try {
    if (editing.mode === 'app') await api('PUT', '/api/vault/app', { key: editing.key, ...body });
    else if (editing.mode === 'custom') await api('PUT', `/api/vault/custom/${editing.item.id}`, body);
    else {
      if (!body.name) return toast('Give the link a name', true);
      await api('POST', '/api/vault/custom', body);
    }
    $('#editor').close();
    toast('Saved');
    await load();
  } catch (e) {
    toast(e.message, true);
  }
});

$('#editor-cancel').addEventListener('click', () => $('#editor').close());
$('#editor-delete').addEventListener('click', async () => {
  if (!confirm('Delete this saved entry?')) return;
  try {
    if (editing.mode === 'app') await api('DELETE', '/api/vault/app', { key: editing.key });
    else if (editing.mode === 'custom') await api('DELETE', `/api/vault/custom/${editing.item.id}`);
    $('#editor').close();
    toast('Deleted');
    await load();
  } catch (e) {
    toast(e.message, true);
  }
});

// ---------------------------------------------------------------------------------------------
// Logs dialog

let logsFor = null;
async function openLogs(c) {
  logsFor = c;
  $('#logs-title').textContent = `Logs: ${c.engine === 'k8s' ? `${c.namespace}/${c.name}` : c.name}`;
  $('#logs-body').textContent = 'Loading…';
  if (!$('#logs').open) $('#logs').showModal();
  const q = new URLSearchParams({ tail: '400', ...itemRef(c) });
  try {
    const r = await api('GET', `/api/logs?${q}`);
    const body = $('#logs-body');
    body.textContent = r.text || '(no output)';
    body.scrollTop = body.scrollHeight;
  } catch (e) {
    $('#logs-body').textContent = e.message;
  }
}
$('#logs-close').addEventListener('click', () => $('#logs').close());
$('#logs-refresh').addEventListener('click', () => logsFor && openLogs(logsFor));

// ---------------------------------------------------------------------------------------------
// Other listeners on this PC

async function loadListeners(force) {
  const box = $('#listeners');
  box.replaceChildren(h('div', { class: 'empty' }, 'Scanning…'));
  try {
    const all = (await api('GET', `/api/listeners${force ? '?force=1' : ''}`)).listeners;
    const listeners = $('#show-services').checked ? all : all.filter((l) => !l.service);
    const hidden = all.length - listeners.length;
    if (!listeners.length) {
      return box.replaceChildren(h('div', { class: 'empty' }, hidden ? `Nothing else is listening, apart from ${hidden} Windows service port(s).` : 'Nothing else is listening.'));
    }
    box.replaceChildren(h('table', {},
      h('thead', {}, h('tr', {}, ['Port', 'Program', 'PID', 'Reachable from', 'Command line', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, listeners.map((l) => h('tr', {},
        h('td', { class: 'port' }, h('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer' }, l.port)),
        h('td', {}, l.name, l.service ? h('small', { class: 'svc', title: 'Runs as a Windows service' }, ` service ${l.service}`) : null),
        h('td', {}, l.pid),
        h('td', {}, l.lanExposed ? h('span', { class: 'tag warn' }, 'network') : h('span', { class: 'tag' }, 'this PC')),
        h('td', { class: 'cmd', title: l.cmd }, l.cmd || ''),
        h('td', {}, h('button', { class: 'btn small ghost', onclick: () => openCustomEditor(null, { name: `${l.name} :${l.port}`, url: l.url }) }, 'Save as link')),
      ))),
    ));
  } catch (e) {
    box.replaceChildren(h('div', { class: 'empty' }, e.message));
  }
}

$('#listeners-section').addEventListener('toggle', (ev) => {
  if (ev.target.open) loadListeners(false);
});
$('#rescan').addEventListener('click', () => loadListeners(true));
$('#show-services').addEventListener('change', () => loadListeners(false));

// ---------------------------------------------------------------------------------------------
// Top bar

$('#search').addEventListener('input', (ev) => {
  filter = ev.target.value.trim().toLowerCase();
  render();
});
$('#refresh').addEventListener('click', async () => {
  await api('POST', '/api/kube/refresh').catch(() => {});
  await load();
});
$('#add-link').addEventListener('click', () => openCustomEditor(null));
$('#open-sources').addEventListener('click', openSources);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) load();
});

load().then(schedule);
