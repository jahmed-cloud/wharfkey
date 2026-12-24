// Wharfkey page: sidebar, five pages (apps, links, logins, ports, settings) and the app details panel.

import { $, APP_ICONS, api, bytes, copy, h, icon, iconBtn, paint, since, toast } from './ui.js';
import {
  ENGINE, allLogins, allPorts, appMatches, buildApps, failed, hostOf, isOn, isOneShot, linkGroups, safeUrl, statusText,
} from './model.js';

const PAGES = {
  apps: { title: 'Apps', icon: 'grid' },
  links: { title: 'Links', icon: 'link' },
  logins: { title: 'Logins', icon: 'key' },
  ports: { title: 'Ports', icon: 'ports' },
  settings: { title: 'Settings', icon: 'sliders' },
};

let state = null; // last answer from the server
let apps = [];
let stats = {};
let offline = '';
const ui = {
  page: 'apps', open: '', tab: 'overview', words: '', filter: 'all', rev: 0,
  shown: new Set(), secretsOpen: new Set(), busy: new Map(),
  logs: { container: '', text: '', find: '', live: false },
  programs: { list: null, services: false, loading: false, error: '' },
  portCheck: { value: '', result: null },
};
const redraw = () => {
  ui.rev += 1;
  render();
};

// ---------------------------------------------------------------------------------------------
// Address bar: #/apps/shop opens the details of shop, so a refresh keeps your place

function go(page, open = '') {
  location.hash = `#/${page}${open ? `/${encodeURIComponent(open)}` : ''}`;
}

function readHash() {
  const [, page, open] = location.hash.split('/');
  const next = PAGES[page] ? page : 'apps';
  if (next !== ui.page) {
    ui.words = '';
    $('#search').value = '';
    window.scrollTo(0, 0);
  }
  const target = next === 'apps' && open ? decodeURIComponent(open) : '';
  if (target !== ui.open) {
    ui.tab = 'overview';
    ui.logs = { container: '', text: '', find: '', live: false };
  }
  ui.page = next;
  ui.open = target;
  if (next === 'ports' && !ui.programs.list) loadPrograms();
  redraw();
}

// ---------------------------------------------------------------------------------------------
// Pieces used on several pages

function link(url, text, cls = 'link') {
  return h('a', { class: cls, href: url, target: '_blank', rel: 'noopener noreferrer', title: url, 'data-fk': `a:${url}:${cls}` }, text);
}

function secret(id, value, what) {
  const shown = ui.shown.has(id);
  return h('span', { class: 'value' },
    h('code', { class: shown ? '' : 'masked', title: shown ? value : null }, shown ? value : '••••••••'),
    iconBtn(shown ? 'eyeOff' : 'eye', `${shown ? 'Hide' : 'Show'} ${what.toLowerCase()}`, () => {
      if (shown) ui.shown.delete(id);
      else ui.shown.add(id);
      redraw();
    }, { 'data-fk': `eye:${id}` }),
    iconBtn('copy', `Copy ${what.toLowerCase()}`, () => copy(value, what), { 'data-fk': `copy:${id}` }));
}

function plain(value, what) {
  return h('span', { class: 'value' }, h('code', { title: value }, value), iconBtn('copy', `Copy ${what.toLowerCase()}`, () => copy(value, what)));
}

const none = () => h('span', { class: 'faint' }, '–');

function dot(status) {
  const cls = { running: 'on', partial: 'part', starting: 'part', error: 'bad' }[status] || '';
  return h('span', { class: `dot ${cls}`, 'aria-hidden': 'true' });
}

function tile(iconName) {
  return h('span', { class: 'tile' }, icon(iconName));
}

function pinButton(key, on, name) {
  return iconBtn('pin', on ? `Unpin ${name}` : `Pin ${name} to the sidebar`, () => save('PUT', '/api/pins', { key, on: !on }), {
    class: on ? 'pin on' : 'pin', 'aria-pressed': String(on), 'data-fk': `pin:${key}`,
  });
}

function toggle(checked, label, onchange, fk) {
  return h('label', { class: 'switch' }, h('input', { type: 'checkbox', role: 'switch', checked, 'data-fk': fk, onchange }), h('span', {}, label));
}

function empty(title, text, action) {
  return h('div', { class: 'empty' }, h('b', {}, title), h('p', {}, text), action);
}

function cpuCell(containers) {
  return h('span', { 'data-stats': containers.map((c) => `${c.engine}:${c.id.slice(0, 12)}`).join(' ') });
}

// ---------------------------------------------------------------------------------------------
// Apps page

function appButtons(app) {
  const busy = ui.busy.get(`app:${app.key}`) || (app.containers.some((c) => ui.busy.has(`item:${c.id}`)) ? 'item' : '');
  const buttons = [];
  if (app.url && app.anyOn) buttons.push(link(app.url, [icon('external'), 'Open'], 'btn small primary'));
  else if (app.url && app.engine !== 'k8s') {
    buttons.push(h('button', { type: 'button', class: 'btn small', disabled: Boolean(busy), title: `Start ${app.name}, then open ${app.url} once it answers`, 'data-fk': `so:${app.key}`, onclick: () => startAndOpen(app) },
      icon(busy === 'open' ? 'loader' : 'external', busy === 'open' ? 'spin' : ''), 'Start & open'));
  } else buttons.push(h('span'));
  const action = app.anyOn ? 'stop' : 'start';
  buttons.push(h('button', { type: 'button', class: `btn small ${action === 'stop' ? 'danger' : 'go'}`, disabled: Boolean(busy), 'data-fk': `act:${app.key}`, onclick: () => appAction(app, action) },
    icon(busy === action ? 'loader' : action === 'stop' ? 'stop' : 'play', busy === action ? 'spin' : ''), action === 'stop' ? 'Stop' : 'Start'));
  return buttons;
}

function appRow(app) {
  const more = app.addresses.length - 1;
  return h('div', {
    class: `app-row${ui.open === app.key ? ' selected' : ''}`,
    onclick: (ev) => {
      if (!ev.target.closest('a, button') && !String(getSelection())) go('apps', ui.open === app.key ? '' : app.key);
    },
  },
  h('div', { class: 'cell-app' }, tile(app.icon),
    h('span', { class: 'two-lines' },
      h('button', { type: 'button', class: 'name', 'aria-expanded': String(ui.open === app.key), 'data-fk': `row:${app.key}`, onclick: () => go('apps', ui.open === app.key ? '' : app.key) }, app.name),
      h('small', {}, `${ENGINE[app.engine]}, ${app.engine === 'k8s' ? `namespace in ${app.context}` : app.containers.length === 1 ? '1 container' : `${app.containers.length} containers`}`))),
  h('div', { class: 'cell-status' }, dot(app.status), h('span', {}, statusText(app))),
  h('div', { class: 'cell-address' },
    app.url ? h('span', { class: 'two-lines' }, link(app.url, hostOf(app.url), 'link mono'),
      app.reach === 'down' ? h('small', { class: 'warn' }, 'Not answering yet') : more > 0 ? h('small', {}, `and ${more} more`) : null) : none()),
  h('div', { class: 'cell-cpu' }, cpuCell(app.containers.filter((c) => c.state === 'running'))),
  h('div', { class: 'cell-actions' }, appButtons(app), pinButton(app.key, app.pinned, app.name)));
}

function appsPage() {
  const byFilter = { all: () => true, running: (a) => a.anyOn, stopped: (a) => !a.anyOn };
  const found = apps.filter((a) => appMatches(a, ui.words));
  const shown = found.filter(byFilter[ui.filter]);
  const on = apps.filter((a) => a.anyOn && a.engine !== 'k8s');
  const label = { all: 'All', running: 'Running', stopped: 'Stopped' };
  const bar = h('div', { class: 'toolbar' },
    h('div', { class: 'segments', role: 'group', 'aria-label': 'Show' }, Object.keys(byFilter).map((f) => h('button', {
      type: 'button', 'aria-pressed': String(ui.filter === f), 'data-fk': `filter:${f}`,
      onclick: () => {
        ui.filter = f;
        redraw();
      },
    }, label[f], h('span', { class: 'count' }, found.filter(byFilter[f]).length)))),
    h('span', { class: 'spacer' }),
    on.length ? h('button', { type: 'button', class: 'btn small', disabled: ui.busy.has('all'), onclick: stopAll }, icon(ui.busy.has('all') ? 'loader' : 'stop', ui.busy.has('all') ? 'spin' : ''), 'Stop all') : null);
  if (!apps.length) return [empty('No apps found yet', 'Containers and workloads show up here by themselves a few seconds after you create them.')];
  return [bar, shown.length
    ? h('div', { class: 'app-list' },
      h('div', { class: 'app-head', 'aria-hidden': 'true' }, h('span', {}, 'App'), h('span', {}, 'Status'), h('span', {}, 'Address'), h('span', { title: '100% is one full processor core' }, 'CPU'), h('span')),
      shown.map(appRow))
    : empty('Nothing here', ui.words ? `No app matches “${ui.words}”.` : ui.filter === 'running' ? 'No app is running.' : 'Every app is running.')];
}

// ---------------------------------------------------------------------------------------------
// App details panel

function addressRow(app, a) {
  const tags = [];
  if (a.lanExposed) tags.push(h('span', { class: 'tag warn', title: 'Other machines on your network can reach this port too' }, 'Open to network'));
  if (a.sharedWith && a.sharedWith.length) tags.push(h('span', { class: 'tag bad', title: `Also used by ${a.sharedWith.join(', ')}. Only one can run at a time.` }, 'Port clash'));
  if (a.note) tags.push(h('span', { class: 'tag', title: a.note }, a.note.split(/ of | service | /)[0]));
  return h('li', {},
    h('span', { class: 'two-lines' }, a.url ? link(a.url, a.label, 'link mono') : h('code', {}, a.label), h('small', {}, a.url ? a.service : `${a.service}, ${a.kind}`)),
    h('span', { class: 'end' }, tags,
      a.url ? iconBtn('copy', 'Copy URL', () => copy(a.url, 'URL')) : iconBtn('copy', 'Copy connection string, with its login', () => copy(a.connection, 'Connection string')),
      a.forwardKey ? iconBtn('x', 'Stop forwarding', () => save('POST', '/api/k8s/forward/stop', { key: a.forwardKey })) : null));
}

function loginBox(title, note, rows, extra) {
  return h('div', { class: 'login' }, h('div', { class: 'login-head' }, h('b', {}, title), h('small', { title: note }, note)),
    h('dl', {}, rows.filter(Boolean).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])), extra);
}

function overviewTab(app) {
  const s = app.saved;
  const forwards = app.containers.flatMap((c) => (c.forwards || []).filter((f) => !f.active).map((f) => ({ c, f })));
  const parts = [];

  parts.push(h('section', {}, h('h3', {}, 'Addresses'),
    app.addresses.length ? h('ul', { class: 'rows' }, app.addresses.map((a) => addressRow(app, a)))
      : h('p', { class: 'faint' }, 'No port is published on this PC.'),
    forwards.length ? h('div', { class: 'chips' }, forwards.map(({ c, f }) => h('button', {
      type: 'button', class: 'btn small', disabled: c.desired === 0 || ui.busy.has(`fwd:${f.key}`), title: f.error ? `Last time it stopped: ${f.error}` : 'Open this service on a free port of this PC',
      onclick: () => forward(c, f),
    }, icon(ui.busy.has(`fwd:${f.key}`) ? 'loader' : 'plug', ui.busy.has(`fwd:${f.key}`) ? 'spin' : ''), `${f.service}:${f.port}`))) : null));

  const boxes = [];
  if (s && (s.url || s.username || s.password)) {
    boxes.push(loginBox('Saved by you', '', [
      s.url && ['URL', link(s.url, hostOf(s.url))],
      s.username && ['ID', plain(s.username, 'ID')],
      s.password && ['Password', secret(`saved|${app.key}`, s.password, 'Password')],
    ]));
  }
  for (const l of app.logins) {
    boxes.push(loginBox(l.label, `Used by ${l.from.join(', ')}`, [
      l.user && ['ID', plain(l.user, 'ID')],
      [l.token ? 'Token' : 'Password', secret(l.id, l.password, l.token ? 'Token' : 'Password')],
    ]));
  }
  parts.push(h('section', {},
    h('div', { class: 'section-head' }, h('h3', {}, 'Logins'), h('button', { type: 'button', class: 'btn small quiet', onclick: () => editApp(app) }, s ? 'Edit yours' : 'Add your own')),
    boxes.length ? boxes : h('p', { class: 'faint' }, 'None found in the container settings.')));

  if (s && s.notes) parts.push(h('section', {}, h('h3', {}, 'Notes'), h('p', { class: 'notes' }, s.notes)));

  if (app.secrets.length) {
    const det = h('details', { open: ui.secretsOpen.has(app.key) }, h('summary', {}, `Other secrets in the settings (${app.secrets.length})`),
      h('dl', { class: 'wide' }, app.secrets.map((x) => [h('dt', {}, x.key), h('dd', {}, secret(`secret|${app.key}|${x.key}`, x.value, x.key))])));
    det.addEventListener('toggle', () => (det.open ? ui.secretsOpen.add(app.key) : ui.secretsOpen.delete(app.key)));
    parts.push(h('section', {}, det));
  }

  if (app.engine !== 'k8s') {
    parts.push(h('section', {}, h('h3', {}, 'Options'),
      toggle(app.autostart, 'Start this app when I sign in to Windows', (ev) => save('PUT', '/api/autostart', { key: app.key, on: ev.target.checked }), `auto:${app.key}`)));
  }
  return parts;
}

function containerState(c) {
  if (c.engine === 'k8s') return c.desired === 0 ? 'Scaled to 0' : `${c.ready} of ${c.desired} ready`;
  if (c.state === 'running') return `Up ${since(c.startedAt)}${c.health ? `, ${c.health}` : ''}`;
  if (isOneShot(c)) return 'One-off job, finished';
  if (failed(c)) return `Stopped with an error (exit code ${c.exitCode})`;
  return c.state === 'exited' || c.state === 'stopped' ? 'Stopped' : c.state;
}

function containersTab(app) {
  return h('ul', { class: 'rows' }, app.containers.map((c) => {
    const busy = ui.busy.get(`item:${c.id}`);
    const on = isOn(c);
    const run = (action) => itemAction(c, action);
    return h('li', { class: 'container' },
      dot(c.health === 'unhealthy' || failed(c) ? 'error' : c.state),
      h('span', { class: 'two-lines' }, h('b', { title: c.name }, c.service), h('small', {}, containerState(c)),
        h('small', { class: 'mono', title: c.image }, c.image.replace(/(^|, )(docker\.io\/(library\/)?|localhost\/)/g, '$1')),
        c.internal.length ? h('small', { title: 'Only other containers can reach these ports' }, `Internal ports: ${c.internal.join(', ')}`) : null),
      h('span', { class: 'end' }, c.state === 'running' ? h('small', { class: 'cpu' }, cpuCell([c])) : null,
        busy ? h('span', { class: 'icon-btn' }, icon('loader', 'spin'))
          : on ? iconBtn('stop', `Stop ${c.service}`, () => run('stop'), { class: 'stop' }) : iconBtn('play', `Start ${c.service}`, () => run('start'), { class: 'go' }),
        iconBtn('restart', `Restart ${c.service}`, () => run('restart'), { disabled: Boolean(busy) || !on }),
        iconBtn('logs', `Logs of ${c.service}`, () => {
          ui.tab = 'logs';
          openLogs(c.id);
        })));
  }));
}

// The one behind the app's main address is usually the one whose logs you want.
function mainContainer(app) {
  const main = app.addresses.find((a) => a.url && a.url === app.url);
  return app.containers.find((c) => main && c.name === main.container) || app.containers.find((c) => c.state === 'running') || app.containers[0];
}

function logsTab(app) {
  return [
    h('div', { class: 'log-tools' },
      h('select', { 'aria-label': 'Container', 'data-fk': 'log-pick', onchange: (ev) => openLogs(ev.target.value) }, app.containers.map((c) => h('option', { value: c.id, selected: c.id === ui.logs.container }, c.service))),
      h('input', {
        type: 'search', placeholder: 'Only lines with…', 'aria-label': 'Only show lines with', value: ui.logs.find, 'data-fk': 'log-find',
        oninput: (ev) => {
          ui.logs.find = ev.target.value;
          fillLogs();
        },
      }),
      toggle(ui.logs.live, 'Live', (ev) => {
        ui.logs.live = ev.target.checked;
        if (ui.logs.live) loadLogs();
      }, 'log-live')),
    h('pre', { id: 'log-text', tabindex: '0', 'aria-label': 'Log lines' }),
  ];
}

function detailPanel(app) {
  const tabs = { overview: 'Overview', containers: app.engine === 'k8s' ? 'Workloads' : 'Containers', logs: 'Logs' };
  const busy = ui.busy.has(`app:${app.key}`);
  return [
    h('div', { class: 'detail-head' }, tile(app.icon),
      h('span', { class: 'two-lines' }, h('h2', {}, app.name), h('small', { class: 'status-line' }, dot(app.status), statusText(app))),
      iconBtn('x', 'Close details', () => go('apps'), { 'data-fk': 'close' })),
    h('div', { class: 'detail-actions' }, appButtons(app).filter((b) => b.className),
      app.anyOn && app.status !== 'running' ? h('button', { type: 'button', class: 'btn small go', disabled: busy, onclick: () => appAction(app, 'start') }, icon('play'), 'Start the rest') : null,
      app.anyOn ? h('button', { type: 'button', class: 'btn small', disabled: busy, onclick: () => appAction(app, 'restart') }, icon('restart'), 'Restart') : null,
      h('button', { type: 'button', class: 'btn small', onclick: () => editApp(app) }, icon('edit'), 'Edit'),
      app.folder ? iconBtn('folder', `Copy folder path: ${app.folder}`, () => copy(app.folder, 'Folder path')) : null),
    h('div', { class: 'tabs', role: 'tablist' }, Object.entries(tabs).map(([id, text]) => h('button', {
      type: 'button', role: 'tab', 'aria-selected': String(ui.tab === id), 'data-fk': `tab:${id}`,
      onclick: () => {
        ui.tab = id;
        if (id === 'logs') openLogs(ui.logs.container || mainContainer(app).id);
        else redraw();
      },
    }, text))),
    h('div', { class: `tab-body ${ui.tab}`, role: 'tabpanel' }, ui.tab === 'overview' ? overviewTab(app) : ui.tab === 'containers' ? containersTab(app) : logsTab(app)),
  ];
}

// ---------------------------------------------------------------------------------------------
// Logs

function openLogs(id) {
  Object.assign(ui.logs, { container: id, text: 'Loading…' });
  redraw();
  loadLogs();
}

async function loadLogs() {
  const id = ui.logs.container;
  const c = state && state.items.find((i) => i.id === id);
  if (!c) return;
  let text;
  try {
    text = (await api('GET', `/api/logs?${new URLSearchParams({ tail: '500', ...ref(c) })}`)).text || '(nothing logged yet)';
  } catch (e) {
    text = e.message;
  }
  if (ui.logs.container !== id) return; // another container was picked in the meantime
  ui.logs.text = text;
  fillLogs();
}

function fillLogs() {
  const pre = $('#log-text');
  if (!pre) return;
  const words = ui.logs.find.trim().toLowerCase();
  // eslint-disable-next-line no-control-regex
  const clean = ui.logs.text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  const text = words ? clean.split('\n').filter((l) => l.toLowerCase().includes(words)).join('\n') || 'No line matches.' : clean;
  if (pre.textContent === text) return;
  const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
  pre.textContent = text;
  if (atEnd) pre.scrollTop = pre.scrollHeight;
}

setInterval(() => {
  if (ui.logs.live && ui.tab === 'logs' && ui.open && !document.hidden) loadLogs();
}, 3000);

// ---------------------------------------------------------------------------------------------
// Links page

function linkCard(l) {
  const url = safeUrl(l.url);
  return h('article', { class: 'link-card' },
    h('div', { class: 'link-head' }, tile(l.icon || 'link'),
      h('span', { class: 'two-lines' }, url ? link(url, l.name, 'name') : h('b', {}, l.name),
        h('small', {}, url ? hostOf(url) : 'No URL', l.reach === 'up' ? ', answering' : l.reach === 'down' ? h('span', { class: 'warn' }, ', not answering') : '')),
      pinButton(`link:${l.id}`, state.pins.includes(`link:${l.id}`), l.name),
      iconBtn('edit', `Edit ${l.name}`, () => editLink(l))),
    l.username || l.password ? h('dl', {},
      l.username ? [h('dt', {}, 'ID'), h('dd', {}, plain(l.username, 'ID'))] : null,
      l.password ? [h('dt', {}, 'Password'), h('dd', {}, secret(`link|${l.id}`, l.password, 'Password'))] : null) : null,
    l.notes ? h('p', { class: 'notes' }, l.notes) : null);
}

function linksPage() {
  if (!state.custom.length) {
    return empty('No links yet', 'Save any address with its ID, password and an icon. Useful for things that are not containers, such as a router page or a shared test site.',
      h('button', { type: 'button', class: 'btn primary', onclick: () => editLink(null) }, 'Add link'));
  }
  const groups = linkGroups(state.custom, state.pins, ui.words);
  if (!groups.length) return empty('Nothing here', `No link matches “${ui.words}”.`);
  return groups.map(([name, links]) => h('section', { class: 'link-group' },
    groups.length > 1 || name ? h('h2', {}, name || 'Other') : null,
    h('div', { class: 'link-grid' }, links.map(linkCard))));
}

// ---------------------------------------------------------------------------------------------
// Logins page

function table(headers, rows) {
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, headers.map((t) => h('th', { scope: 'col' }, t)))), h('tbody', {}, rows)));
}

function loginsPage() {
  const all = allLogins(state, apps);
  const rows = all.filter((r) => !ui.words || `${r.app} ${r.label} ${r.user} ${r.url}`.toLowerCase().includes(ui.words));
  if (!all.length) return empty('No logins yet', 'Logins found in your containers and the ones you save show up here.');
  if (!rows.length) return empty('Nothing here', `No login matches “${ui.words}”.`);
  return table(['App', 'Login', 'ID', 'Password', 'Address'], rows.map((r, i) => h('tr', { class: i && rows[i - 1].app === r.app ? 'same' : '' },
    h('td', {}, h('button', { type: 'button', class: 'name', onclick: () => (r.appKey ? go('apps', r.appKey) : editLink(r.link)) }, r.app)),
    h('td', {}, r.label),
    h('td', {}, r.user ? plain(r.user, 'ID') : none()),
    h('td', {}, r.password ? secret(r.id, r.password, r.token ? 'Token' : 'Password') : none()),
    h('td', {}, r.url ? link(r.url, hostOf(r.url), 'link mono') : r.address ? h('code', {}, r.address) : none()))));
}

// ---------------------------------------------------------------------------------------------
// Ports page

const portAnswer = (r) => ({
  free: `Port ${r.port} is free.`,
  claimed: `Port ${r.port} is free right now, but ${r.claimedBy.join(', ')} will need it.`,
  used: `Port ${r.port} is in use${r.claimedBy.length ? ` by ${r.claimedBy.join(', ')}` : ''}.`,
  reserved: `Windows has reserved port ${r.port}, so apps cannot use it.`,
}[r.status] + (r.next ? ` Next free port: ${r.next}.` : ''));

function portsPage() {
  const all = allPorts(apps).filter((p) => p.port);
  const rows = all.filter((p) => !ui.words || `${p.port} ${p.app} ${p.service} ${p.kind}`.toLowerCase().includes(ui.words));
  const pr = ui.programs;
  const programs = (pr.list || []).filter((l) => (pr.services || !l.service) && (!ui.words || `${l.port} ${l.name} ${l.cmd}`.toLowerCase().includes(ui.words)));
  const r = ui.portCheck.result;
  return [
    h('section', {}, h('h2', {}, 'Is a port free?'),
      h('form', {
        class: 'port-check',
        onsubmit: (ev) => {
          ev.preventDefault();
          checkPort(ev.target.elements.port.value);
        },
      },
      h('input', { name: 'port', type: 'number', min: 1, max: 65535, required: true, placeholder: '3000', 'aria-label': 'Port number', value: ui.portCheck.value, 'data-fk': 'port-input',
        oninput: (ev) => { // remembered, so a refresh of the page does not wipe a half-typed number
          ui.portCheck.value = ev.target.value;
        },
      }),
      h('button', { class: 'btn', type: 'submit' }, 'Check'),
      r ? h('p', { role: 'status', class: r.error ? 'warn' : '' }, r.error || portAnswer(r)) : null)),
    h('section', {}, h('h2', {}, 'Ports of your apps'),
      rows.length ? table(['Port', 'App', 'Part', 'Kind', 'Status', 'Reachable from', ''], rows.map((p) => h('tr', {},
        h('td', { class: 'mono' }, p.url ? link(p.url, String(p.port), 'link mono') : String(p.port)),
        h('td', {}, h('button', { type: 'button', class: 'name', onclick: () => go('apps', p.appKey) }, p.app)),
        h('td', {}, p.service),
        h('td', {}, p.kind === 'http' ? 'Web page' : p.kind),
        h('td', {}, h('span', { class: 'status-line' }, dot(p.on ? 'running' : ''), p.on ? 'Running' : 'Stopped'),
          p.sharedWith && p.sharedWith.length ? h('small', { class: 'bad block' }, `Clashes with ${p.sharedWith.join(', ')}`) : null),
        h('td', {}, p.lanExposed ? h('span', { class: 'tag warn' }, 'Your network') : 'This PC'),
        h('td', { class: 'right' }, iconBtn('copy', p.url ? 'Copy URL' : 'Copy connection string, with its login', () => copy(p.url || p.connection, p.url ? 'URL' : 'Connection string'))))))
        : h('p', { class: 'faint' }, ui.words ? 'No port matches.' : 'No app publishes a port.')),
    h('section', {},
      h('div', { class: 'section-head' }, h('h2', {}, 'Other programs on this PC'),
        toggle(pr.services, 'Include Windows services', (ev) => {
          pr.services = ev.target.checked;
          redraw();
        }, 'services'),
        h('button', { type: 'button', class: 'btn small', disabled: pr.loading, onclick: () => loadPrograms(true) }, icon(pr.loading ? 'loader' : 'restart', pr.loading ? 'spin' : ''), 'Scan again')),
      pr.error ? h('p', { class: 'warn' }, pr.error)
        : !pr.list ? h('p', { class: 'faint' }, 'Scanning…')
          : programs.length ? table(['Port', 'Program', 'Reachable from', 'Command', ''], programs.map((l) => h('tr', {},
            h('td', {}, link(l.url, String(l.port), 'link mono')),
            h('td', {}, l.name, l.service ? h('small', { class: 'block' }, `Service ${l.service}`) : null),
            h('td', {}, l.lanExposed ? h('span', { class: 'tag warn' }, 'Your network') : 'This PC'),
            h('td', { class: 'command', title: l.cmd }, l.cmd || none()),
            h('td', { class: 'right' }, h('button', { type: 'button', class: 'btn small', onclick: () => editLink(null, { name: l.name, url: l.url }) }, 'Save as link')))))
            : h('p', { class: 'faint' }, 'No other program is listening.')),
  ];
}

async function checkPort(value) {
  ui.portCheck.value = value;
  try {
    ui.portCheck.result = await api('GET', `/api/port?port=${encodeURIComponent(value)}`);
  } catch (e) {
    ui.portCheck.result = { error: e.message };
  }
  redraw();
}

async function loadPrograms(force) {
  Object.assign(ui.programs, { loading: true, error: '' });
  redraw();
  try {
    ui.programs.list = (await api('GET', `/api/listeners${force ? '?force=1' : ''}`)).listeners;
  } catch (e) {
    ui.programs.error = e.message;
  }
  ui.programs.loading = false;
  redraw();
}

// ---------------------------------------------------------------------------------------------
// Settings page

function setting(title, status, text, ...controls) {
  return h('div', { class: 'setting' }, h('div', {}, h('b', {}, status === null ? null : dot(status), title), text ? h('p', {}, text) : null), h('div', { class: 'controls' }, controls));
}

function settingsPage() {
  const { podman: p, docker: d, kube: k } = state;
  const working = ui.busy.get('machine');
  const machineBtn = (action, text) => h('button', { type: 'button', class: 'btn small', disabled: Boolean(working), onclick: () => machine(action) }, working === action ? icon('loader', 'spin') : null, text);
  const machineOn = p.machine && p.machine.state === 'running';
  const own = apps.filter((a) => a.engine !== 'k8s');
  const theme = document.documentElement.dataset.theme || 'system';
  const report = state.autostart.report;
  return [
    h('section', {}, h('h2', {}, 'Where apps come from'), h('div', { class: 'panel' },
      setting('Podman', p.ok ? 'running' : p.installed ? 'error' : '', !p.installed ? 'Not installed.' : p.ok ? `Running, ${p.count} containers.` : machineOn ? 'Running, but not answering. A restart usually fixes this.' : `The Podman machine is ${p.machine ? p.machine.state : 'not answering'}.`,
        p.installed && machineOn ? [machineBtn('restart', 'Restart'), machineBtn('stop', 'Stop')] : p.installed ? machineBtn('start', 'Start') : null),
      setting('Docker', d.available && !d.isPodman ? (d.ok ? 'running' : 'error') : '', d.available && d.isPodman ? 'Podman answers Docker’s address on this PC, so its containers are listed once, under Podman.'
        : d.available ? (d.ok ? `${d.name || 'Docker'} ${d.version || ''}, ${d.count} containers.` : d.error)
          : 'Not running or not installed. Docker Desktop and Rancher Desktop are found by themselves once they run.'),
      setting('Kubernetes', k.installed && k.contexts.some((c) => c.enabled) ? 'running' : '', k.installed === false ? 'kubectl is not installed. Once it is, your local clusters show up here.'
        : k.installed === null || k.loading ? 'Checking…' : !k.contexts.length ? 'kubectl is installed, but no cluster is set up yet.' : 'Local clusters are on by default. Turn on a remote one only if you mean to: Stop scales its workloads to 0.'),
      k.installed && k.contexts.length ? h('div', { class: 'setting-list' },
        k.contexts.map((c) => h('div', {}, toggle(c.enabled, `${c.name} (${c.local ? 'local' : 'remote'})`, (ev) => kubeContext(c, ev.target.checked), `ctx:${c.name}`), c.error ? h('small', { class: 'bad block' }, c.error) : null)),
        toggle(k.showSystemNamespaces, 'Show system namespaces', (ev) => save('PUT', '/api/settings/kube', { showSystemNamespaces: ev.target.checked }), 'sys-ns')) : null)),

    h('section', {}, h('h2', {}, 'When I sign in to Windows'), h('div', { class: 'panel' },
      h('div', { class: 'setting-list first' },
        toggle(state.autostart.podman, 'Start Podman', (ev) => save('PUT', '/api/autostart', { podman: ev.target.checked }), 'auto:podman'),
        own.map((a) => toggle(a.autostart, `Start ${a.name}`, (ev) => save('PUT', '/api/autostart', { key: a.key, on: ev.target.checked }), `auto:${a.key}`))),
      h('p', { class: 'hint pad' }, 'Turning on an app starts Podman too when the app needs it. This needs the Wharfkey shortcut in your Startup folder.'),
      report.ranAt ? h('div', { class: 'report' }, h('b', {}, `Last sign-in, ${new Date(report.ranAt).toLocaleString()}`), report.lines.map((l) => h('p', { class: l.ok ? '' : 'bad' }, l.text)), report.running ? h('p', {}, 'Still working…') : null) : null)),

    h('section', {}, h('h2', {}, 'Appearance'), h('div', { class: 'panel' }, setting('Theme', null, '',
      h('select', { 'aria-label': 'Theme', 'data-fk': 'theme', onchange: (ev) => setTheme(ev.target.value) }, [['system', 'Same as Windows'], ['light', 'Light'], ['dark', 'Dark']].map(([v, t]) => h('option', { value: v, selected: theme === v }, t)))))),

    h('section', {}, h('h2', {}, 'Backup'), h('div', { class: 'panel' }, setting('Links and saved logins', null, 'The file contains your saved passwords as plain text, so keep it somewhere private. Loading a file adds to what you have.',
      h('button', { type: 'button', class: 'btn small', onclick: downloadBackup }, 'Download'),
      h('button', { type: 'button', class: 'btn small', onclick: loadBackup }, 'Load a file')))),
  ];
}

function setTheme(value) {
  if (value === 'system') {
    delete document.documentElement.dataset.theme;
    localStorage.removeItem('theme');
  } else {
    document.documentElement.dataset.theme = value;
    localStorage.setItem('theme', value);
  }
}

function kubeContext(c, on) {
  if (on && !c.local && !confirm(`${c.name} is a remote cluster. Start and Stop will change real workloads there. Turn it on?`)) return redraw();
  return save('PUT', '/api/settings/kube', { contexts: { [c.name]: on } });
}

async function downloadBackup() {
  try {
    const data = await api('GET', '/api/backup');
    const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })), download: `wharfkey-backup-${data.exportedAt.slice(0, 10)}.json` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) {
    toast(e.message, true);
  }
}

function loadBackup() {
  const input = h('input', { type: 'file', accept: 'application/json,.json' });
  input.addEventListener('change', async () => {
    try {
      const data = JSON.parse(await input.files[0].text());
      const n = await api('POST', '/api/backup', data);
      toast(`Loaded ${n.links} links and ${n.apps} saved logins`);
      await load();
    } catch (e) {
      toast(e instanceof SyntaxError ? 'That file is not a Wharfkey backup.' : e.message, true);
    }
  });
  input.click();
}

// ---------------------------------------------------------------------------------------------
// Sidebar, banner and drawing

function sidebar() {
  const counts = { apps: apps.length, links: state.custom.length, logins: allLogins(state, apps).length };
  paint($('#nav'), JSON.stringify([ui.page, counts]), () => Object.entries(PAGES).map(([id, p]) => h('a', { href: `#/${id}`, 'aria-current': ui.page === id ? 'page' : null, 'data-fk': `nav:${id}` },
    icon(p.icon), h('span', {}, p.title), counts[id] ? h('span', { class: 'count' }, counts[id]) : null)));

  const pins = [
    ...apps.filter((a) => a.pinned).map((a) => ({ name: a.name, icon: a.icon, url: a.anyOn ? a.url : '', key: a.key, status: a.status })),
    ...state.custom.filter((l) => state.pins.includes(`link:${l.id}`)).map((l) => ({ name: l.name, icon: l.icon || 'link', url: safeUrl(l.url), status: l.reach === 'up' ? 'running' : '' })),
  ];
  paint($('#pinned'), JSON.stringify(pins), () => (pins.length ? [h('h2', {}, 'Pinned'), pins.map((p) => (p.url
    ? h('a', { href: p.url, target: '_blank', rel: 'noopener noreferrer', title: `Open ${p.url}` }, icon(p.icon), h('span', {}, p.name), p.status ? dot(p.status) : null)
    : h('a', { href: p.key ? `#/apps/${encodeURIComponent(p.key)}` : '#/links', title: `${p.name} details` }, icon(p.icon), h('span', {}, p.name), dot(p.status))))] : []));

  const { podman: p, docker: d, kube: k } = state;
  const engines = [
    p.installed && ['Podman', p.ok ? 'running' : 'error', p.ok ? 'running' : 'needs attention'],
    d.available && !d.isPodman && ['Docker', d.ok ? 'running' : 'error', d.ok ? 'running' : 'needs attention'],
    k.installed && k.contexts.some((c) => c.enabled) && ['Kubernetes', k.contexts.some((c) => c.enabled && c.error) ? 'error' : 'running', k.contexts.some((c) => c.enabled && c.error) ? 'needs attention' : 'connected'],
  ].filter(Boolean);
  paint($('#engines'), JSON.stringify(engines), () => engines.map(([name, status, text]) => h('a', { href: '#/settings' }, dot(status), `${name} ${text}`)));
}

function banner() {
  const el = $('#banner');
  const p = state && state.podman;
  const working = ui.busy.has('machine');
  let text = '';
  let action = null;
  if (offline) text = `Wharfkey is not running (${offline}). Start it with Start-Portal.ps1. This page reconnects by itself.`;
  else if (p && p.installed && !p.ok) {
    const stuck = p.machine && p.machine.state === 'running';
    text = working ? 'Working on Podman. This can take a minute.' : stuck ? 'Podman says it is running but does not answer. This often happens after sleep.' : `Podman is ${p.machine && p.machine.state !== 'unknown' ? p.machine.state : 'not answering'}, so its apps are missing from the list.`;
    action = [stuck ? 'restart' : 'start', stuck ? 'Restart Podman' : 'Start Podman'];
  }
  el.hidden = !text;
  paint(el, `${text}${working}`, () => [h('span', {}, text), action && h('button', { type: 'button', class: 'btn small primary', disabled: working, onclick: () => machine(action[0]) }, working ? icon('loader', 'spin') : null, action[1])]);
}

function subtitle() {
  const own = state.items.filter((c) => c.engine !== 'k8s');
  switch (ui.page) {
    case 'apps': return `${own.filter((c) => c.state === 'running').length} of ${own.length} containers running`;
    case 'links': return 'Your own addresses, with their logins';
    case 'logins': return 'Every ID and password in one place';
    case 'ports': return 'Which program uses which port';
    default: return '';
  }
}

function render() {
  banner();
  if (!state) return;
  sidebar();
  $('#title').textContent = PAGES[ui.page].title;
  $('#subtitle').textContent = subtitle();
  $('#search').hidden = ui.page === 'settings';
  $('#add-link').hidden = ui.page !== 'links';
  document.title = `${PAGES[ui.page].title} · Wharfkey`;

  const pages = { apps: appsPage, links: linksPage, logins: loginsPage, ports: portsPage, settings: settingsPage };
  const signature = JSON.stringify([ui.page, ui.rev, state]);
  $('#page').className = `page-${ui.page}`;
  paint($('#page'), signature, () => pages[ui.page]());

  const app = ui.page === 'apps' && apps.find((a) => a.key === ui.open);
  $('#body').classList.toggle('with-detail', Boolean(app));
  $('#detail').hidden = !app;
  // Uptimes move on their own, so the containers tab is also redrawn every minute.
  if (app) paint($('#detail'), JSON.stringify([ui.rev, app, ui.tab, ui.tab === 'containers' && Math.floor(Date.now() / 60000)]), () => detailPanel(app));
  fillLogs();
  fillStats();
}

function fillStats() {
  for (const el of document.querySelectorAll('[data-stats]')) {
    const found = el.dataset.stats.split(' ').map((k) => stats[k]).filter(Boolean);
    const cpu = found.filter((s) => s.cpu !== null);
    const memory = found.reduce((n, s) => n + s.memory, 0);
    const total = cpu.reduce((n, s) => n + s.cpu, 0);
    const text = cpu.length ? `${total < 10 ? total.toFixed(1) : Math.round(total)}%` : '–';
    el.textContent = memory ? `${text}, ${bytes(memory)}` : text;
  }
}

// ---------------------------------------------------------------------------------------------
// Talking to the server

function ref(c) {
  if (c.engine === 'podman') return { engine: 'podman', name: c.name };
  if (c.engine === 'docker') return { engine: 'docker', id: c.id };
  return { engine: 'k8s', context: c.context, namespace: c.namespace, kind: c.kind, name: c.name };
}

const groupRef = (app) => (app.engine === 'k8s' ? { engine: 'k8s', context: app.context, namespace: app.namespace } : { engine: app.engine, group: app.key });

async function load() {
  try {
    state = await api('GET', '/api/state');
    offline = '';
    apps = buildApps(state);
  } catch (e) {
    offline = e.message;
  }
  render();
}

async function loadStats() {
  if (ui.page !== 'apps' || !state || !state.items.some((c) => c.state === 'running' && c.engine !== 'k8s')) return;
  stats = await api('GET', '/api/stats').catch(() => ({}));
  fillStats();
}

async function save(method, path, body) {
  try {
    await api(method, path, body);
  } catch (e) {
    toast(e.message, true);
  }
  ui.rev += 1; // puts a switch back if saving failed
  await load();
}

async function whileBusy(key, value, work) {
  ui.busy.set(key, value);
  redraw();
  try {
    return await work();
  } catch (e) {
    toast(e.message, true);
    return undefined;
  } finally {
    ui.busy.delete(key);
    ui.rev += 1;
    await load();
  }
}

const DONE = { start: 'Started', stop: 'Stopped', restart: 'Restarted' };

const appAction = (app, action) => whileBusy(`app:${app.key}`, action, async () => {
  await api('POST', '/api/action', { ...groupRef(app), scope: 'group', action });
  toast(`${DONE[action]} ${app.name}`);
});

const itemAction = (c, action) => whileBusy(`item:${c.id}`, action, async () => {
  await api('POST', '/api/action', { ...ref(c), scope: 'item', action });
  toast(`${DONE[action]} ${c.service}`);
});

const machine = (action) => {
  if (action !== 'start' && state.podman.ok && !confirm(`${action === 'stop' ? 'Stop' : 'Restart'} Podman? Every running Podman container stops.`)) return undefined;
  return whileBusy('machine', action, async () => {
    await api('POST', `/api/machine/${action}`);
    toast(`${DONE[action]} Podman`);
  });
};

const forward = (c, f) => whileBusy(`fwd:${f.key}`, 'start', async () => {
  const r = await api('POST', '/api/k8s/forward', { context: c.context, namespace: c.namespace, service: f.service, port: f.port });
  toast(`${f.service}:${f.port} is now on localhost:${r.localPort}`);
});

function stopAll() {
  const on = apps.filter((a) => a.anyOn && a.engine !== 'k8s');
  if (!on.length || !confirm(`Stop ${on.length === 1 ? 'this app' : `these ${on.length} apps`}?\n\n${on.map((a) => a.name).join('\n')}`)) return undefined;
  return whileBusy('all', 'stop', async () => {
    const problems = [];
    for (const app of on) await api('POST', '/api/action', { ...groupRef(app), scope: 'group', action: 'stop' }).catch((e) => problems.push(`${app.name}: ${e.message}`));
    if (problems.length) throw new Error(problems.join('\n'));
    toast('Stopped all apps');
  });
}

// The tab must be opened during the click, or the browser blocks it as a pop-up.
function startAndOpen(app) {
  const { url } = app;
  const tab = window.open('', '_blank');
  if (tab) {
    tab.opener = null;
    tab.document.title = `Starting ${app.name}`;
    tab.document.body.textContent = `Starting ${app.name}. This page opens by itself once it answers.`;
  }
  return whileBusy(`app:${app.key}`, 'open', async () => {
    try {
      await api('POST', '/api/action', { ...groupRef(app), scope: 'group', action: 'start' });
      const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(url);
      for (let i = 0; local; i++) {
        if ((await api('GET', `/api/reach?url=${encodeURIComponent(url)}`)).up) break;
        if (i >= 60) throw new Error(`${app.name} started, but ${url} did not answer within a minute. Check its logs.`);
        await new Promise((resolve) => { setTimeout(resolve, 1000); });
      }
      if (tab && !tab.closed) tab.location.replace(url);
      toast(tab ? `Opened ${app.name}` : `${app.name} is ready. The browser blocked the new tab, so use Open.`, !tab);
    } catch (e) {
      if (tab) tab.close();
      throw e;
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Editor for links and for your own login on an app

let editing = null; // { save(body), remove(), }
let chosenIcon = '';
const field = (name) => $('#editor-form').elements.namedItem(name);

function drawIcons(fallback) {
  const current = chosenIcon || fallback;
  const pick = (name) => {
    chosenIcon = name;
    drawIcons(fallback);
    $(`#icon-grid [title="${name}"]`).focus();
  };
  $('#icon-grid').replaceChildren(...APP_ICONS.map((name, i) => h('button', {
    type: 'button', role: 'radio', 'aria-checked': String(current === name), title: name, 'aria-label': name, tabindex: current === name ? '0' : '-1',
    onclick: () => pick(name),
    onkeydown: (ev) => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[ev.key];
      if (!step) return;
      ev.preventDefault();
      pick(APP_ICONS[(i + step + APP_ICONS.length) % APP_ICONS.length]);
    },
  }, icon(name))));
}

function openEditor({ title, entry, isLink, canDelete, fallbackIcon, onSave, onDelete }) {
  editing = { onSave, onDelete, isLink };
  $('#editor-title').textContent = title;
  $('#editor-name-row').hidden = !isLink;
  for (const name of ['name', 'category', 'url', 'username', 'password', 'notes']) field(name).value = entry[name] || '';
  $('#categories').replaceChildren(...[...new Set(state.custom.map((l) => l.category).filter(Boolean))].sort().map((c) => h('option', { value: c })));
  chosenIcon = entry.icon || '';
  drawIcons(fallbackIcon);
  $('#editor-delete').hidden = !canDelete;
  $('#editor').showModal();
  field(isLink && !entry.name ? 'name' : 'url').focus();
}

function editLink(item, prefill) {
  openEditor({
    title: item ? 'Edit link' : 'Add link', entry: item || prefill || {}, isLink: true, canDelete: Boolean(item), fallbackIcon: 'link',
    onSave: (body) => (item ? api('PUT', `/api/vault/custom/${item.id}`, body) : api('POST', '/api/vault/custom', body)),
    onDelete: () => api('DELETE', `/api/vault/custom/${item.id}`),
  });
}

function editApp(app) {
  openEditor({
    title: `Your details for ${app.name}`, entry: app.saved || {}, isLink: false, canDelete: Boolean(app.saved), fallbackIcon: app.icon,
    onSave: (body) => api('PUT', '/api/vault/app', { key: app.key, ...body }),
    onDelete: () => api('DELETE', '/api/vault/app', { key: app.key }),
  });
}

async function finishEditing(work, message) {
  try {
    await work();
  } catch (e) {
    return toast(e.message, true); // stays open, so nothing typed is lost
  }
  $('#editor').close();
  toast(message);
  return load();
}

$('#editor-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const text = (name) => field(name).value;
  const body = { url: text('url').trim(), username: text('username'), password: text('password'), notes: text('notes'), icon: chosenIcon };
  if (editing.isLink) Object.assign(body, { name: text('name').trim(), category: text('category').trim() });
  finishEditing(() => editing.onSave(body), 'Saved');
});
$('#editor-cancel').addEventListener('click', () => $('#editor').close());
$('#editor-delete').addEventListener('click', () => {
  if (confirm('Delete this saved entry?')) finishEditing(() => editing.onDelete(), 'Deleted');
});
$('#generate').addEventListener('click', () => {
  // 64 characters, so every random byte maps to one of them evenly.
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  field('password').value = [...crypto.getRandomValues(new Uint8Array(20))].map((n) => letters[n & 63]).join('');
});

// ---------------------------------------------------------------------------------------------
// Start

$('#search').addEventListener('input', (ev) => {
  ui.words = ev.target.value.trim().toLowerCase();
  redraw();
});
$('#add-link').addEventListener('click', () => editLink(null));
document.addEventListener('keydown', (ev) => {
  if ($('#editor').open || ev.ctrlKey || ev.altKey || ev.metaKey) return;
  const typing = ev.target.closest && ev.target.closest('input, textarea, select');
  if (ev.key === '/' && !typing && !$('#search').hidden) {
    ev.preventDefault();
    $('#search').focus();
  } else if (ev.key === 'Escape' && !typing && ui.open) go('apps');
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) load();
});
window.addEventListener('hashchange', readHash);

readHash();
load().then(loadStats);
setInterval(() => {
  if (!document.hidden) load().then(loadStats);
}, 5000);
