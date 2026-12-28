// Wharfkey page: sidebar, the app list with its details panel, links, logins, ports and settings.
// Images, compose, volumes and networks are in manage.js; setup and sign-in in gate.js.

import {
  $, APP_ICONS, api, ask, button, bytes, copy, dialog, h, holdsSelection, icon, iconBtn, keepTyped, options, paint, remember, remembered, since, table, toast,
} from './ui.js';
import { createManagePages } from './manage.js';
import { pass, passwordChoices } from './gate.js';
import {
  allLogins, allPorts, appMatches, buildApps, failed, hostOf, isOn, isOneShot, isUnhealthy, linkGroups, safeUrl, statusText,
} from './model.js';

const PAGES = {
  apps: { title: 'Apps', icon: 'apps' },
  links: { title: 'Links', icon: 'link' },
  logins: { title: 'Logins', icon: 'key' },
  compose: { title: 'Compose', icon: 'layers', group: 'Containers' },
  images: { title: 'Images', icon: 'box' },
  volumes: { title: 'Volumes', icon: 'database' },
  networks: { title: 'Networks', icon: 'network' },
  machines: { title: 'Machines', icon: 'server', group: 'System' },
  ports: { title: 'Ports', icon: 'ports' },
  activity: { title: 'Activity', icon: 'activity' },
  settings: { title: 'Settings', icon: 'settings' },
};

let state = null; // last answer from the server
let apps = [];
let stats = {};
let offline = '';
const noLogs = () => ({ container: '', text: '', find: '', live: false, times: ui.logs.times, lines: ui.logs.lines, atEnd: true, top: 0 });
const ui = {
  page: 'apps', open: '', tab: 'overview', words: '', filter: 'all', rev: 0,
  where: remembered('where'), // the machine to look at: '' for all, 'here' for this PC, or one of the servers
  shown: new Set(), secretsOpen: new Set(),
  busy: new Map(), // what is being done: "app:docker:shop" -> "stop"
  trouble: new Map(), // what did not work, shown until it is solved or tried again
  logs: { container: '', text: '', find: '', live: false, times: false, lines: 500, atEnd: true, top: 0 },
  stopping: new Set(), // the apps that "Stop all" is about
  programs: { list: null, services: false, loading: false, error: '' },
  portCheck: { value: '', result: null },
  conn: '', // the engine or server chosen on the Manage pages
  command: { container: '', text: '', output: '', busy: false },
};
const redraw = () => {
  ui.rev += 1;
  render();
};
// Does this belong to the machine that is chosen in the menu?
const LOCAL = ['podman', 'docker', 'k8s'];
const inView = (conn) => !ui.where || (ui.where === 'here' ? LOCAL.includes(conn) : conn === ui.where);
const seenApps = () => apps.filter((a) => inView(a.conn));
function lookAt(where) {
  ui.where = where;
  remember('where', where);
  manager.visited();
  redraw();
}
const manager = createManagePages({ inView, lookAt, ui, state: () => state, apps: () => apps, redraw, reload: () => load(), go: (...a) => go(...a) });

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
  let target = '';
  try {
    if (next === 'apps' && open) target = decodeURIComponent(open);
  } catch {
    /* an address that was cut off or typed wrong: show the list */
  }
  if (target !== ui.open) {
    ui.tab = 'overview';
    ui.logs = noLogs();
    ui.command = { container: '', text: '', output: '', busy: false };
  }
  if (next !== ui.page) manager.visited(); // fetch the lists again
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
  if (!value) return h('span', { class: 'faint' }, 'Not shown');
  const always = state.passwords === 'show';
  const shown = always || ui.shown.has(id);
  return h('span', { class: 'value' },
    h('code', { class: shown ? '' : 'masked', title: shown ? value : null }, shown ? value : '••••••••'),
    always ? null : iconBtn(shown ? 'eyeOff' : 'eye', `${shown ? 'Hide' : 'Show'} ${what.toLowerCase()}`, () => {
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
  const cls = { running: 'on', partial: 'part', starting: 'part', stopping: 'part', paused: 'part', unhealthy: 'part', looping: 'bad', restarting: 'bad', error: 'bad' }[status] || '';
  return h('span', { class: `dot ${cls}`, 'aria-hidden': 'true' });
}

// What is happening to an app at this moment, asked for here or elsewhere.
function doing(app) {
  return ui.busy.get(`app:${app.key}`) || (app.containers.some((c) => c.state === 'stopping') || (ui.busy.has('all') && ui.stopping.has(app.key) && app.anyOn) ? 'stop' : '');
}

function statusChip(app) {
  const now = doing(app);
  if (now) {
    const left = app.containers.filter(isOn).length;
    const text = { stop: app.total > 1 && left ? `Stopping, ${left} left` : 'Stopping', restart: 'Restarting', open: app.running === app.total ? 'Waiting for it' : 'Starting', start: app.total > 1 ? `Starting, ${app.running} of ${app.total}` : 'Starting' }[now];
    return h('span', { class: 'chip part', role: 'status' }, icon('loader', 'spin'), text);
  }
  const cls = { running: 'on', partial: 'part', starting: 'part', paused: 'part', unhealthy: 'part', looping: 'bad', error: 'bad' }[app.status] || '';
  return h('span', { class: `chip ${cls}` }, statusText(app));
}

const NOT_DONE = { stop: 'Did not stop', start: 'Did not start', open: 'Did not open', restart: 'Did not restart' };
const troubleOf = (app) => ui.trouble.get(`app:${app.key}`);

function tile(iconName) {
  return h('span', { class: 'tile' }, icon(iconName));
}

function pinButton(key, on, name) {
  return iconBtn(on ? 'pinned' : 'pin', on ? `Unpin ${name}` : `Pin ${name} to the sidebar`, () => save('PUT', '/api/pins', { key, on: !on }), {
    class: on ? 'pin on' : 'pin', 'aria-pressed': String(on), 'data-fk': `pin:${key}`,
  });
}

function toggle(checked, label, onchange, fk) {
  return h('label', { class: 'switch' }, h('input', { type: 'checkbox', role: 'switch', checked, 'data-fk': fk, onchange }), h('span', {}, label));
}

function empty(title, text, action) {
  return h('div', { class: 'empty' }, tile(PAGES[ui.page].icon), h('b', {}, title), h('p', {}, text), action);
}

function cpuCell(containers) {
  return h('span', { 'data-stats': containers.map((c) => `${c.conn}:${c.id.slice(0, 12)}`).join(' ') });
}

// ---------------------------------------------------------------------------------------------
// Apps page

function appButtons(app) {
  const busy = doing(app) || (app.containers.some((c) => ui.busy.has(`item:${c.id}`)) ? 'item' : '');
  const buttons = [];
  const on = app.anyOn && app.status !== 'paused';
  if (app.url && on) buttons.push(link(app.url, [icon('external'), 'Open'], 'btn small open'));
  else if (app.url && app.engine !== 'k8s') {
    buttons.push(h('button', { type: 'button', class: 'btn small', disabled: Boolean(busy), title: `Start ${app.name}, then open ${app.url} once it answers`, 'data-fk': `so:${app.key}`, onclick: () => startAndOpen(app) },
      icon(busy === 'open' ? 'loader' : 'external', busy === 'open' ? 'spin' : ''), 'Start & open'));
  } else buttons.push(h('span'));
  // While something is going on, the button stays what it was.
  const action = { stop: 'stop', start: 'start', open: 'start' }[busy] || (on ? 'stop' : 'start');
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
      h('small', {}, `${app.place}, ${app.engine === 'k8s' ? `namespace in ${app.context}` : app.containers.length === 1 ? '1 container' : `${app.containers.length} containers`}`))),
  h('div', { class: 'cell-status' }, statusChip(app), troubleOf(app) ? h('small', { class: 'bad block', title: troubleOf(app).text }, NOT_DONE[troubleOf(app).action]) : null),
  h('div', { class: 'cell-address' },
    app.url ? h('span', { class: 'two-lines' }, link(app.url, hostOf(app.url), 'link mono'),
      app.reach === 'down' ? h('small', { class: 'warn' }, 'Not answering yet') : more > 0 ? h('small', {}, `and ${more} more`) : null) : none()),
  h('div', { class: 'cell-cpu' }, cpuCell(app.containers.filter((c) => c.state === 'running'))),
  h('div', { class: 'cell-actions' }, appButtons(app), pinButton(app.key, app.pinned, app.name)));
}

// What "Stop all" is about: what is on the page, so only the machine and the words that were chosen.
const stoppable = () => seenApps().filter((a) => a.anyOn && a.engine !== 'k8s' && appMatches(a, ui.words));

function appsPage() {
  const byFilter = { all: () => true, running: (a) => a.anyOn, stopped: (a) => !a.anyOn, attention: (a) => a.attention };
  const found = seenApps().filter((a) => appMatches(a, ui.words));
  // Only there when it has something to say, or while you look at it.
  if (ui.filter !== 'attention' && !found.some(byFilter.attention)) delete byFilter.attention;
  const shown = found.filter(byFilter[ui.filter]);
  const on = stoppable();
  const label = { all: 'All', running: 'Running', stopped: 'Stopped', attention: 'Needs attention' };
  const bar = h('div', { class: 'toolbar wrap' },
    h('div', { class: 'segments', role: 'group', 'aria-label': 'Show' }, Object.keys(byFilter).map((f) => h('button', {
      type: 'button', 'aria-pressed': String(ui.filter === f), 'data-fk': `filter:${f}`,
      onclick: () => {
        ui.filter = f;
        redraw();
      },
    }, ui.filter === f ? icon('check') : f === 'attention' ? icon('warning') : null, label[f], h('span', { class: 'count' }, found.filter(byFilter[f]).length)))),
    h('span', { class: 'spacer' }),
    on.length ? h('button', { type: 'button', class: 'btn quiet', disabled: ui.busy.has('all'), onclick: stopAll }, icon(ui.busy.has('all') ? 'loader' : 'stop', ui.busy.has('all') ? 'spin' : ''), ui.words ? `Stop these ${on.length}` : 'Stop all') : null);
  if (!seenApps().length) return [empty('No apps found yet', 'Containers and workloads show up here by themselves a few seconds after you create them.')];
  return [bar, shown.length
    ? h('div', { class: 'app-list' },
      h('div', { class: 'app-head', 'aria-hidden': 'true' }, h('span', {}, 'App'), h('span', {}, 'Status'), h('span', {}, 'Address'), h('span', { title: '100% is one full processor core' }, 'Load'), h('span')),
      shown.map(appRow))
    : empty('Nothing here', ui.words ? `No app matches “${ui.words}”.` : { running: 'No app is running.', attention: 'Every app is fine.' }[ui.filter] || 'Every app is running.')];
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
      !a.url && !a.connection ? null : a.url ? iconBtn('copy', 'Copy URL', () => copy(a.url, 'URL')) : iconBtn('copy', 'Copy connection string, with its login', () => copy(a.connection, 'Connection string')),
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

  if (troubleOf(app)) parts.push(h('div', { class: 'notice', role: 'alert' }, icon('warning'), h('div', {}, h('b', {}, NOT_DONE[troubleOf(app).action]), h('p', {}, troubleOf(app).text))));
  parts.push(h('section', {}, h('h3', {}, 'Addresses'),
    app.addresses.length ? h('ul', { class: 'rows' }, app.addresses.map((a) => addressRow(app, a)))
      : h('p', { class: 'faint' }, 'No port is published on this PC.'),
    forwards.length ? h('div', { class: 'chips' }, forwards.map(({ c, f }) => h('button', {
      type: 'button', class: 'btn small', disabled: c.desired === 0 || ui.busy.has(`fwd:${f.key}`), title: f.error ? `Last time it stopped: ${f.error}` : 'Open this service on a free port of this PC',
      onclick: () => forward(c, f),
    }, icon(ui.busy.has(`fwd:${f.key}`) ? 'loader' : 'plug', ui.busy.has(`fwd:${f.key}`) ? 'spin' : ''), `${f.service}:${f.port}`))) : null));

  const boxes = [];
  if (s && (s.url || s.username || s.password || s.hasPassword)) {
    boxes.push(loginBox('Saved by you', '', [
      s.url && ['URL', link(s.url, hostOf(s.url))],
      s.username && ['ID', plain(s.username, 'ID')],
      (s.password || s.hasPassword) && ['Password', secret(`saved|${app.key}`, s.password, 'Password')],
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
    boxes.length ? boxes : h('p', { class: 'faint' }, state.passwords === 'never' ? 'Wharfkey is set to never show logins from containers.' : 'None found in the container settings.')));

  if (s && s.notes) parts.push(h('section', {}, h('h3', {}, 'Notes'), h('p', { class: 'notes' }, s.notes)));

  if (app.secrets.length) {
    const det = h('details', { open: ui.secretsOpen.has(app.key) }, h('summary', {}, `Other secrets in the settings (${app.secrets.length})`),
      h('dl', { class: 'wide' }, app.secrets.map((x) => [h('dt', {}, x.key), h('dd', {}, secret(`secret|${app.key}|${x.key}`, x.value, x.key))])));
    det.addEventListener('toggle', () => (det.open ? ui.secretsOpen.add(app.key) : ui.secretsOpen.delete(app.key)));
    parts.push(h('section', {}, det));
  }

  if (state.startup.supported && (app.conn === 'podman' || app.conn === 'docker')) {
    parts.push(h('section', {}, h('h3', {}, 'Options'),
      toggle(app.autostart, 'Start this app when I sign in to Windows', (ev) => save('PUT', '/api/autostart', { key: app.key, on: ev.target.checked }), `auto:${app.key}`)));
  }
  return parts;
}

function containerState(c) {
  if (c.engine === 'k8s') return c.desired === 0 ? 'Scaled to 0' : `${c.ready} of ${c.desired} ready`;
  if (c.state === 'stopping') return 'Stopping…';
  if (c.state === 'paused') return 'Paused';
  if (c.state === 'restarting') return `Keeps stopping and starting again${c.exitCode ? ` (exit code ${c.exitCode})` : ''}. Its logs say why`;
  if (c.state === 'running') return `Up ${since(c.startedAt)}${c.health ? `, ${c.health}` : ''}`;
  if (isOneShot(c)) return 'One-off job, finished';
  if (failed(c)) return `Stopped with an error (exit code ${c.exitCode})`;
  return c.state === 'exited' || c.state === 'stopped' ? 'Stopped' : c.state;
}

function containersTab(app) {
  return h('ul', { class: 'rows' }, app.containers.map((c) => {
    const busy = ui.busy.get(`item:${c.id}`) || (c.state === 'stopping' ? 'stop' : '');
    const on = isOn(c);
    const run = (action) => itemAction(c, action);
    return h('li', { class: 'container' },
      dot(isUnhealthy(c) || failed(c) ? 'error' : c.state),
      h('span', { class: 'two-lines' }, h('b', { title: c.name }, c.service), h('small', {}, containerState(c)),
        h('small', { class: 'mono', title: c.image }, c.image.replace(/(^|, )(docker\.io\/(library\/)?|localhost\/)/g, '$1')),
        c.internal.length ? h('small', { title: 'Only other containers can reach these ports' }, `Internal ports: ${c.internal.join(', ')}`) : null),
      h('span', { class: 'end' }, c.state === 'running' ? h('small', { class: 'cpu' }, cpuCell([c])) : null,
        c.state === 'paused' && !busy ? iconBtn('play', `Continue ${c.service}`, () => run('start'), { class: 'go' }) : null,
        busy ? h('span', { class: 'icon-btn' }, icon('loader', 'spin'))
          : on ? iconBtn('stop', `Stop ${c.service}`, () => run('stop'), { class: 'stop' }) : iconBtn('play', `Start ${c.service}`, () => run('start'), { class: 'go' }),
        iconBtn('restart', `Restart ${c.service}`, () => run('restart'), { disabled: Boolean(busy) || !on }),
        iconBtn('logs', `Logs of ${c.service}`, () => {
          ui.tab = 'logs';
          openLogs(c.id);
        }),
        c.engine === 'k8s' ? null : iconBtn('info', `All settings of ${c.service}`, () => inspect(c)),
        c.engine === 'k8s' ? null : iconBtn('trash', `Remove ${c.service}`, () => removeContainer(app, c), { disabled: Boolean(busy) })));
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
      iconBtn('copy', 'Copy these lines', () => copy(shownLogs(), 'Log'), { 'data-fk': 'log-copy' }),
      iconBtn('pull', 'Save these lines as a file', () => {
        const c = app.containers.find((x) => x.id === ui.logs.container);
        saveFile(`${c ? c.name : app.name}-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.log`, shownLogs(), 'text/plain');
      }, { 'data-fk': 'log-save' })),
    h('div', { class: 'log-tools more' },
      toggle(ui.logs.live, 'Live', (ev) => {
        ui.logs.live = ev.target.checked;
        if (ui.logs.live) loadLogs();
      }, 'log-live'),
      toggle(ui.logs.times, 'Times', (ev) => {
        ui.logs.times = ev.target.checked;
        loadLogs();
      }, 'log-times'),
      h('span', { class: 'spacer' }),
      h('select', { class: 'low', 'aria-label': 'How many lines', 'data-fk': 'log-lines', onchange: (ev) => {
        ui.logs.lines = Number(ev.target.value);
        loadLogs();
      } }, options([[500, 'Last 500'], [2000, 'Last 2000'], [5000, 'Last 5000']], ui.logs.lines))),
    h('pre', { id: 'log-text', tabindex: '0', 'aria-label': 'Log lines' }),
  ];
}

// One command at a time. A full terminal would need a second program running inside the container.
function commandTab(app) {
  const on = app.containers.filter((c) => c.state === 'running');
  const cmd = ui.command;
  if (!on.length) return h('p', { class: 'faint pad-top' }, 'Start the app first. Commands run inside a running container.');
  if (!on.some((c) => c.id === cmd.container)) cmd.container = (on.find((c) => c === mainContainer(app)) || on[0]).id;
  return [
    h('form', { class: 'log-tools', onsubmit: async (ev) => {
      ev.preventDefault();
      Object.assign(cmd, { busy: true, output: '' });
      redraw();
      try {
        const r = await api('POST', '/api/containers/exec', { conn: app.conn, id: cmd.container, command: cmd.text });
        cmd.output = `${r.output || '(no output)'}${r.exitCode ? `\n(ended with code ${r.exitCode})` : ''}`;
      } catch (e) {
        cmd.output = e.message;
      }
      cmd.busy = false;
      redraw();
    } },
    h('select', { 'aria-label': 'Container', 'data-fk': 'cmd-pick', onchange: (ev) => { cmd.container = ev.target.value; } }, options(on.map((c) => [c.id, c.service]), cmd.container)),
    h('input', { class: 'mono grow', placeholder: 'ls -la /', 'aria-label': 'Command', value: cmd.text, spellcheck: 'false', autocomplete: 'off', 'data-fk': 'cmd-text', oninput: (ev) => { cmd.text = ev.target.value; } }),
    h('button', { type: 'submit', class: 'btn', disabled: cmd.busy }, cmd.busy ? icon('loader', 'spin') : null, 'Run')),
    h('pre', { class: 'output', tabindex: '0', 'aria-label': 'Output' }, cmd.output || 'The output shows up here.'),
  ];
}

async function inspect(c) {
  try {
    const info = await api('GET', `/api/containers/inspect?conn=${c.conn}&id=${c.id}`);
    const text = JSON.stringify(info, null, 2);
    dialog(`Settings of ${c.name}`, h('pre', { class: 'output tall', tabindex: '0' }, text), { wide: true, actions: [button('Copy', () => copy(text, 'Settings'))] });
  } catch (e) {
    toast(e.message, true);
  }
}

async function removeContainer(app, c) {
  if (!await ask(`Remove ${c.name}?`, `${c.state === 'running' ? 'This container is running. ' : ''}Everything stored only inside it is lost. Named volumes are kept.`, 'Remove', { danger: true })) return undefined;
  return whileBusy(`item:${c.id}`, 'remove', async () => {
    await api('POST', '/api/containers/remove', { conn: c.conn, id: c.id });
    if (app.containers.length === 1) go('apps');
    return `Removed ${c.name}`;
  });
}

function detailPanel(app) {
  const tabs = { overview: 'Overview', containers: app.engine === 'k8s' ? 'Workloads' : 'Containers', logs: 'Logs', ...(app.engine === 'k8s' ? {} : { command: 'Command' }) };
  const busy = ui.busy.has(`app:${app.key}`);
  // An update makes new containers. Then the logs of the old one are no use any more.
  if (ui.tab === 'logs' && !app.containers.some((c) => c.id === ui.logs.container)) {
    Object.assign(ui.logs, { container: mainContainer(app).id, text: 'Loading…', atEnd: true });
    loadLogs();
  }
  return [
    h('div', { class: 'detail-head' }, tile(app.icon),
      h('span', { class: 'two-lines' }, h('h2', {}, app.name), h('small', {}, app.place)), statusChip(app),
      iconBtn('x', 'Close details', () => go('apps'), { 'data-fk': 'close' })),
    h('div', { class: 'detail-actions' }, appButtons(app).filter((b) => b.className),
      app.running && app.running < app.total ? h('button', { type: 'button', class: 'btn small go', disabled: busy, onclick: () => appAction(app, 'start') }, icon('play'), 'Start the rest') : null,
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
    h('div', { class: `tab-body ${ui.tab}`, role: 'tabpanel' }, ui.tab === 'overview' ? overviewTab(app) : ui.tab === 'containers' ? containersTab(app) : ui.tab === 'command' ? commandTab(app) : logsTab(app)),
  ];
}

// ---------------------------------------------------------------------------------------------
// Logs

function openLogs(id) {
  if ($('#log-text')) $('#log-text').textContent = ''; // its place in the old log means nothing in the new one
  Object.assign(ui.logs, { container: id, text: 'Loading…', atEnd: true });
  redraw();
  loadLogs();
}

let logsAsked = 0;
let logsWaiting = false;
async function loadLogs() {
  const id = ui.logs.container;
  const c = state && state.items.find((i) => i.id === id);
  if (!c) return;
  logsAsked += 1;
  const turn = logsAsked;
  let text;
  logsWaiting = true;
  try {
    text = (await api('GET', `/api/logs?${new URLSearchParams({ tail: ui.logs.lines, ...(ui.logs.times ? { times: 1 } : {}), ...ref(c) })}`, undefined, 40)).text || '(nothing logged yet)';
  } catch (e) {
    text = e.message;
  }
  if (turn !== logsAsked) return; // something else was asked for in the meantime
  logsWaiting = false;
  ui.logs.text = text;
  fillLogs();
}

// "2026-12-28T06:01:37.552136100Z" -> "12-28 07:01:37", on the clock of this PC.
function clock(time) {
  const t = new Date(time);
  if (Number.isNaN(t.getTime())) return time;
  const two = (n) => String(n).padStart(2, '0');
  return `${two(t.getMonth() + 1)}-${two(t.getDate())} ${two(t.getHours())}:${two(t.getMinutes())}:${two(t.getSeconds())}`;
}

// Where you are in the log. Asked before it is drawn again.
function notePlace() {
  const pre = $('#log-text');
  if (pre && pre.firstChild) Object.assign(ui.logs, { top: pre.scrollTop, atEnd: pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40 });
}

function shownLogs() {
  const words = ui.logs.find.trim().toLowerCase();
  // eslint-disable-next-line no-control-regex
  let clean = ui.logs.text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
  if (ui.logs.times) clean = clean.replace(/^(\[[^\]]*\] )?(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d)) ?/gm, (all, pod, time) => `${pod || ''}${clock(time)}  `);
  return words ? clean.split('\n').filter((l) => l.toLowerCase().includes(words)).join('\n') || 'No line matches.' : clean;
}

// Follows the end, unless you scrolled up to read. New lines wait while you select some.
function fillLogs() {
  const pre = $('#log-text');
  if (!pre || holdsSelection(pre)) return;
  const text = shownLogs();
  if (pre.textContent === text) return;
  notePlace();
  const { atEnd, top } = ui.logs;
  pre.textContent = text;
  pre.scrollTop = atEnd ? pre.scrollHeight : top;
}

setInterval(() => {
  if (ui.logs.live && ui.tab === 'logs' && ui.open && !document.hidden && !logsWaiting) loadLogs();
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
    l.username || l.password || l.hasPassword ? h('dl', {},
      l.username ? [h('dt', {}, 'ID'), h('dd', {}, plain(l.username, 'ID'))] : null,
      l.password || l.hasPassword ? [h('dt', {}, 'Password'), h('dd', {}, secret(`link|${l.id}`, l.password, 'Password'))] : null) : null,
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

function loginsPage() {
  const all = allLogins(ui.where ? { ...state, custom: [] } : state, seenApps());
  const rows = all.filter((r) => !ui.words || `${r.app} ${r.label} ${r.user} ${r.url}`.toLowerCase().includes(ui.words));
  if (!all.length) return state.passwords === 'never' ? empty('Logins are not shown', 'Wharfkey is set to never show passwords. You can change that in Settings.') : empty('No logins yet', 'Logins found in your containers and the ones you save show up here.');
  if (!rows.length) return empty('Nothing here', `No login matches “${ui.words}”.`);
  return table(['App', 'Login', 'ID', 'Password', 'Address'], rows.map((r, i) => h('tr', { class: i && rows[i - 1].app === r.app ? 'same' : '' },
    h('td', {}, h('button', { type: 'button', class: 'name', onclick: () => (r.appKey ? go('apps', r.appKey) : editLink(r.link)) }, r.app)),
    h('td', {}, r.label),
    h('td', {}, r.user ? plain(r.user, 'ID') : none()),
    h('td', {}, r.password || r.hasPassword ? secret(r.id, r.password, r.token ? 'Token' : 'Password') : none()),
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
  const all = allPorts(seenApps()).filter((p) => p.port);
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
        h('td', {}, h('button', { type: 'button', class: 'name', onclick: () => go('apps', p.appKey) }, p.app), p.server ? h('small', { class: 'block' }, `on ${p.server}`) : null),
        h('td', {}, p.service),
        h('td', {}, p.kind === 'http' ? 'Web page' : p.kind),
        h('td', {}, h('span', { class: 'status-line' }, dot(p.on ? 'running' : ''), p.on ? 'Running' : 'Stopped'),
          p.sharedWith && p.sharedWith.length ? h('small', { class: 'bad block' }, `Clashes with ${p.sharedWith.join(', ')}`) : null),
        h('td', {}, p.server ? (p.url || p.connection ? 'Your network' : `Only ${p.server}`) : p.lanExposed ? h('span', { class: 'tag warn' }, 'Your network') : 'This PC'),
        h('td', { class: 'right' }, !p.url && !p.connection ? null : iconBtn('copy', p.url ? 'Copy URL' : 'Copy connection string, with its login', () => copy(p.url || p.connection, p.url ? 'URL' : 'Connection string'))))))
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

// ---------------------------------------------------------------------------------------------
// Machines page: this PC, and the others that are managed from here

function thisPc() {
  const { podman: p, docker: d, kube: k } = state;
  const working = ui.busy.get('machine');
  const machineBtn = (action, text) => h('button', { type: 'button', class: 'btn small', disabled: Boolean(working), onclick: () => machine(action) }, working === action ? icon('loader', 'spin') : null, text);
  const machineOn = p.machine && p.machine.state === 'running';
  return h('section', {}, h('h2', {}, 'This PC'), h('div', { class: 'panel' },
      setting('Podman', p.ok ? 'running' : p.installed ? 'error' : '', !p.installed ? 'Not installed.' : p.ok ? `Running, ${p.count} containers.` : machineOn ? 'Running, but not answering. A restart usually fixes this.' : `The Podman machine is ${p.machine ? p.machine.state : 'not answering'}.`,
        p.installed && machineOn ? [machineBtn('restart', 'Restart'), machineBtn('stop', 'Stop')] : p.installed ? machineBtn('start', 'Start') : null),
      setting('Docker', d.available ? (d.isPodman ? '' : 'running') : /^(Not running|$)/.test(d.reason || '') ? '' : 'error', d.available && d.isPodman ? 'Podman answers Docker’s address on this PC, so its containers are listed once, under Podman.'
        : d.available ? `${d.name || 'Docker'} ${d.version || ''}, ${d.count} containers.`
          : `${d.reason || 'Not running or not installed.'} Docker Desktop and Rancher Desktop are found by themselves once they run.`),
      setting('Kubernetes', k.installed && k.contexts.some((c) => c.enabled) ? 'running' : '', k.installed === false ? 'kubectl is not installed. Once it is, your local clusters show up here.'
        : k.installed === null || k.loading ? 'Checking…' : !k.contexts.length ? 'kubectl is installed, but no cluster is set up yet.' : 'Local clusters are on by default. Turn on a remote one only if you mean to: Stop scales its workloads to 0.'),
      k.installed && k.contexts.length ? h('div', { class: 'setting-list' },
        k.contexts.map((c) => h('div', {}, toggle(c.enabled, `${c.name} (${c.local ? 'local' : 'remote'})`, (ev) => kubeContext(c, ev.target.checked), `ctx:${c.name}`), c.error ? h('small', { class: 'bad block' }, c.error) : null)),
        toggle(k.showSystemNamespaces, 'Show system namespaces', (ev) => save('PUT', '/api/settings/kube', { showSystemNamespaces: ev.target.checked }), 'sys-ns')) : null));
}

const WAY = { agent: 'Wharfkey agent on', ssh: 'SSH to', tls: 'Docker with certificates on', tcp: 'Open Docker port on' };

function machineCard(s) {
  const own = state.items.filter((c) => c.conn === s.conn);
  const on = own.filter((c) => c.state === 'running');
  const [cls, word] = s.ok ? ['on', 'Connected'] : s.status.pending ? ['', 'Connecting'] : ['bad', 'Not reachable'];
  return h('article', { class: 'machine' },
    h('div', { class: 'link-head' }, tile('server'), h('span', { class: 'two-lines' }, h('b', {}, s.name),
      h('small', {}, `${WAY[s.type]} ${s.user ? `${s.user}@` : ''}${s.host}${s.port ? `:${s.port}` : ''}`)), h('span', { class: `chip ${cls}` }, word)),
    s.ok ? h('dl', {}, h('dt', {}, 'Engine'), h('dd', {}, `${s.status.name} ${s.status.version}`), h('dt', {}, 'Running'), h('dd', {}, `${on.length} of ${own.length} containers`), h('dt', {}, 'Load'), h('dd', {}, cpuCell(on)))
      : h('p', { class: s.status.pending ? 'faint' : 'warn' }, s.status.reason),
    h('div', { class: 'machine-actions' }, button('Show its apps', () => {
      lookAt(s.conn);
      go('apps');
    }, { cls: 'small tonal', disabled: !s.ok }), button('Disconnect', async () => {
      if (await ask(`Disconnect ${s.name}?`, s.type === 'agent' ? 'Wharfkey no longer shows it, and the agent there no longer lets this PC in. Its containers keep running.' : 'Wharfkey no longer shows it. Nothing on the server changes.', 'Disconnect')) save('DELETE', '/api/servers', { conn: s.conn });
    }, { cls: 'small quiet' })));
}

function machinesPage() {
  const found = state.servers.filter((s) => !ui.words || `${s.name} ${s.host}`.toLowerCase().includes(ui.words));
  return [
    h('section', {}, h('h2', {}, 'Other machines'), state.servers.length
      ? found.length ? h('div', { class: 'machine-grid' }, found.map(machineCard)) : h('p', { class: 'faint' }, 'No machine matches.')
      : empty('Only this PC so far', 'Manage the containers of your other machines from here too. You get one command with a unique code; run it on the other machine, and it shows up by itself.', button('Add a machine', () => manager.machineDialog(), { cls: 'primary', name: 'plus' }))),
    ui.words ? null : thisPc(),
  ].filter(Boolean);
}

function settingsPage() {
  const own = apps.filter((a) => a.conn === 'podman' || a.conn === 'docker');
  const theme = document.documentElement.dataset.theme || 'system';
  const report = state.autostart.report;
  return [
    passwordsAndSignIn(),
    !state.startup.supported ? null : h('section', {}, h('h2', {}, 'When I sign in to Windows'), h('div', { class: 'panel' },
      h('div', { class: 'setting-list first' },
        toggle(state.startup.on, 'Start Wharfkey', (ev) => save('PUT', '/api/settings/startup', { on: ev.target.checked }), 'auto:wharfkey'),
        toggle(state.autostart.podman, 'Start Podman', (ev) => save('PUT', '/api/autostart', { podman: ev.target.checked }), 'auto:podman'),
        own.map((a) => toggle(a.autostart, `Start ${a.name}`, (ev) => save('PUT', '/api/autostart', { key: a.key, on: ev.target.checked }), `auto:${a.key}`))),
      h('p', { class: 'hint pad' }, !state.startup.on && (state.autostart.podman || state.autostart.apps.length) ? h('span', { class: 'warn' }, 'Turn on “Start Wharfkey” as well: it is what starts the others.') : 'Turning on an app starts Podman too when the app needs it.'),
      report.ranAt ? h('div', { class: 'report' }, h('b', {}, `Last sign-in, ${new Date(report.ranAt).toLocaleString()}`), report.lines.map((l) => h('p', { class: l.ok ? '' : 'bad' }, l.text)), report.running ? h('p', {}, 'Still working…') : null) : null)),

    h('section', {}, h('h2', {}, 'Appearance'), h('div', { class: 'panel' }, setting('Theme', null, '',
      h('select', { 'aria-label': 'Theme', 'data-fk': 'theme', onchange: (ev) => setTheme(ev.target.value) }, [['system', 'Same as the system'], ['light', 'Light'], ['dark', 'Dark']].map(([v, t]) => h('option', { value: v, selected: theme === v }, t)))))),

    h('section', {}, h('h2', {}, 'Backup'), h('div', { class: 'panel' }, setting('Links and saved logins', null, state.passwords === 'never' ? 'The file leaves out passwords, because they are never shown. Loading a file adds to what you have.' : 'The file contains your saved passwords as plain text, so keep it somewhere private. Loading a file adds to what you have.',
      h('button', { type: 'button', class: 'btn small', onclick: downloadBackup }, 'Download'),
      h('button', { type: 'button', class: 'btn small', onclick: loadBackup }, 'Load a file')))),
  ];
}

function passwordsAndSignIn() {
  const setMode = async (mode) => {
    if (mode === 'show' && state.signIn && !await ask('Show all passwords straight away?', 'Only do this on a test server or your own test PC.', 'Show them')) return redraw();
    return save('PUT', '/api/settings/passwords', { mode });
  };
  const change = () => {
    const on = Boolean(state.signIn);
    const problem = h('p', { class: 'bad', role: 'alert' });
    const input = (name, text, type, complete, hint) => h('label', { class: 'field' }, h('span', {}, text), h('input', { name, type, autocomplete: complete, value: name === 'user' ? state.signIn : '' }), hint ? h('small', {}, hint) : null);
    const f = h('form', { class: 'form' }, on ? input('current', 'Current password', 'password', 'current-password') : null, input('user', 'ID', 'text', 'username'), input('password', on ? 'New password' : 'Password', 'password', 'new-password', 'At least 8 characters'), problem);
    const send = async (user) => {
      const v = (n) => (f.elements.namedItem(n) ? f.elements.namedItem(n).value : '');
      if (user && !v('user').trim()) {
        problem.textContent = 'Choose an ID.';
        return;
      }
      try {
        await api('PUT', '/api/settings/login', { user: user ? v('user') : '', password: v('password'), current: v('current') });
      } catch (e) {
        problem.textContent = e.message;
        return;
      }
      box.close();
      toast(user ? 'Sign-in saved' : 'Sign-in is off');
      load();
    };
    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      send(true);
    });
    const box = dialog('Sign-in to Wharfkey', f, { actions: [on ? button('Turn off sign-in', () => send(false)) : null, button('Save', () => send(true), { cls: 'primary' })] });
  };
  return h('section', {}, h('h2', {}, 'Passwords and sign-in'), h('div', { class: 'panel' },
    h('div', { class: 'setting-list first' }, h('b', {}, 'Passwords on the page'), passwordChoices(state.passwords, setMode)),
    setting('Sign-in to Wharfkey', null, state.signIn ? `On, as ${state.signIn}. The page asks for the ID and password.` : 'Off. That is fine on your own PC: the page can only be opened from this machine. Turn it on if others use this PC, or if it holds real logins.',
      button(state.signIn ? 'Change' : 'Turn on', change, { cls: 'small' }))));
}

function setTheme(value) {
  if (value === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = value;
  remember('theme', value === 'system' ? '' : value);
}

async function kubeContext(c, on) {
  if (on && !c.local && !await ask(`Turn on ${c.name}?`, 'This is a remote cluster. Start and Stop will change real workloads there.', 'Turn on', { danger: true })) return redraw();
  return save('PUT', '/api/settings/kube', { contexts: { [c.name]: on } });
}

function saveFile(name, text, type) {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function downloadBackup() {
  try {
    const data = await api('GET', '/api/backup');
    saveFile(`wharfkey-backup-${data.exportedAt.slice(0, 10)}.json`, JSON.stringify(data, null, 2), 'application/json');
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

async function signOut() {
  await api('DELETE', '/api/session').catch(() => {});
  remember('session-key', '');
  location.reload();
}

function sidebar() {
  const lost = state.servers.filter((s) => !s.ok && !s.status.pending).length;
  const counts = { apps: seenApps().length, links: state.custom.length, logins: allLogins(ui.where ? { ...state, custom: [] } : state, seenApps()).length, machines: lost || (state.servers.length && state.servers.length + 1), activity: state.jobs.filter((j) => j.status === 'running').length };
  paint($('#nav'), JSON.stringify([ui.page, counts, lost]), () => Object.entries(PAGES).map(([id, p]) => [p.group ? h('h2', {}, p.group) : null, h('a', { href: `#/${id}`, 'aria-current': ui.page === id ? 'page' : null, 'data-fk': `nav:${id}` },
    icon(p.icon, '', ui.page === id), h('span', {}, p.title), counts[id] ? h('span', { class: `count${id === 'machines' && lost ? ' alert' : ''}`, title: id === 'machines' && lost ? `${lost} not reachable` : null }, counts[id]) : null)]));

  const machines = [['', 'All machines'], ['here', 'This PC'], ...state.servers.map((s) => [s.conn, s.name])];
  if (!machines.some(([where]) => where === ui.where)) lookAt('');
  $('#machine-bar').hidden = !state.servers.length;
  paint($('#machine-bar'), JSON.stringify([machines, ui.where]), () => [icon(ui.where && ui.where !== 'here' ? 'server' : 'pc'),
    h('select', { 'aria-label': 'Machine to look at', 'data-fk': 'where', onchange: (ev) => lookAt(ev.target.value) }, options(machines, ui.where))]);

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
    ...state.servers.map((s) => [s.name, s.ok ? 'running' : s.status.pending ? 'starting' : 'error', s.ok ? 'connected' : s.status.pending ? 'connecting' : 'not reachable']),
  ].filter(Boolean);
  // With many machines, only the ones that need attention are named.
  const trouble = engines.filter(([, status]) => status !== 'running');
  const shown = engines.length < 4 ? engines : trouble.length ? trouble : [['All machines', 'running', 'connected']];
  paint($('#engines'), JSON.stringify([shown, state.signIn]), () => [shown.map(([name, status, text]) => h('a', { href: '#/machines' }, dot(status), h('span', {}, `${name} ${text}`))),
    state.signIn ? button('Sign out', signOut, { cls: 'small quiet', name: 'signout' }) : null]);
}

function banner() {
  const el = $('#banner');
  const p = state && state.podman;
  const working = ui.busy.has('machine');
  let text = '';
  let action = null;
  if (offline) text = offline;
  else if (p && p.installed && !p.ok) {
    const stuck = p.machine && p.machine.state === 'running';
    text = working ? 'Working on Podman. This can take a minute.' : stuck ? 'Podman says it is running but does not answer. This often happens after sleep.' : `Podman is ${p.machine && p.machine.state !== 'unknown' ? p.machine.state : 'not answering'}, so its apps are missing from the list.`;
    action = [stuck ? 'restart' : 'start', stuck ? 'Restart Podman' : 'Start Podman'];
  }
  el.hidden = !text;
  paint(el, `${text}${working}`, () => [h('span', {}, text), action && h('button', { type: 'button', class: 'btn small primary', disabled: working, onclick: () => machine(action[0]) }, working ? icon('loader', 'spin') : null, action[1])]);
}

function subtitle() {
  const own = state.items.filter((c) => c.engine !== 'k8s' && inView(c.conn));
  switch (ui.page) {
    case 'apps': return `${own.filter((c) => c.state === 'running').length} of ${own.length} containers running`;
    case 'links': return 'Your own addresses, with their logins';
    case 'logins': return 'Every ID and password in one place';
    case 'ports': return 'Which program uses which port';
    case 'compose': return 'Several containers, described in one file';
    case 'images': return 'Pull, store and clean up';
    case 'volumes': return 'Data that outlives its container';
    case 'networks': return 'Which containers can reach each other';
    case 'machines': return 'This PC, and the others you manage from here';
    case 'activity': return 'Tasks since Wharfkey was started';
    case 'settings': return 'Passwords, sign-in, what starts by itself, and backup';
    default: return '';
  }
}

// quiet: nobody asked for this, there is just news. Then text that is being selected stays selected.
function render(quiet = false) {
  banner();
  if (!state) return;
  sidebar();
  $('#title').textContent = PAGES[ui.page].title;
  $('#subtitle').textContent = subtitle();
  $('#search-bar').hidden = ui.page === 'settings' || ui.page === 'activity';
  // The main thing to do on a page is always in the same place.
  const action = { apps: ['Run a container', () => manager.runDialog()], links: ['Add link', () => editLink(null)], compose: ['New project', () => manager.stackDialog(null)], machines: ['Add a machine', () => manager.machineDialog()] }[ui.page];
  $('#main-action').hidden = !action;
  paint($('#main-action'), ui.page, () => (action ? button(action[0], action[1], { cls: 'primary', name: 'plus' }) : []));
  document.title = `${PAGES[ui.page].title} · Wharfkey`;

  const pages = { apps: appsPage, links: linksPage, logins: loginsPage, ports: portsPage, machines: machinesPage, settings: settingsPage, ...manager.pages };
  const signature = JSON.stringify([ui.page, ui.rev, state]);
  $('#page').className = `page-${ui.page}`;
  if (!quiet || !holdsSelection($('#page'))) paint($('#page'), signature, () => pages[ui.page]());

  const app = ui.page === 'apps' && apps.find((a) => a.key === ui.open);
  $('#body').classList.toggle('with-detail', Boolean(app));
  $('#detail').hidden = !app;
  notePlace();
  // Uptimes move on their own, so the containers tab is also redrawn every minute.
  if (app && !(quiet && holdsSelection($('#detail')))) paint($('#detail'), JSON.stringify([ui.rev, app, ui.tab, ui.tab === 'containers' && Math.floor(Date.now() / 60000)]), () => detailPanel(app));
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
    const parts = [text, memory ? h('small', {}, bytes(memory)) : ''];
    if (el.textContent !== parts.map((p) => p.textContent ?? p).join('')) el.replaceChildren(...parts);
  }
}

// ---------------------------------------------------------------------------------------------
// Talking to the server

function ref(c) {
  if (c.conn === 'k8s') return { conn: 'k8s', context: c.context, namespace: c.namespace, kind: c.kind, name: c.name };
  return { conn: c.conn, id: c.id, name: c.name };
}

const groupRef = (app) => (app.conn === 'k8s' ? { conn: 'k8s', context: app.context, namespace: app.namespace } : { conn: app.conn, group: app.key });

let asked = 0; // questions so far,
let drawn = 0; // the newest one that was answered,
let waiting = 0; // and how many are still open

async function load() {
  asked += 1;
  const turn = asked;
  let next = null;
  let problem = '';
  waiting += 1;
  try {
    next = await api('GET', '/api/state', undefined, 90);
  } catch (e) {
    if (e.status === 401) return $('#gate').hidden ? pass(load) : undefined; // signed out, or the server was restarted
    problem = e.status ? `The list could not be read: ${e.message}` : `${e.message} If it is not running, start it the way you did before, for example with its shortcut. This page reconnects by itself.`;
  } finally {
    waiting -= 1;
  }
  if (turn < drawn) return undefined; // an older answer that came late: what is shown is newer
  drawn = turn;
  offline = problem;
  if (next) {
    state = next;
    apps = buildApps(state);
    // A problem that solved itself is no longer worth a warning.
    for (const app of apps) if (troubleOf(app) && !ui.busy.has(`app:${app.key}`) && (troubleOf(app).action === 'stop' ? !app.anyOn : app.running === app.total)) ui.trouble.delete(`app:${app.key}`);
  }
  return render(true);
}

// While something is going on, look every second, so the page shows how far it is.
let following = false;
async function follow() {
  if (following) return;
  following = true;
  while (ui.busy.size) {
    await new Promise((r) => { setTimeout(r, 1000); });
    if (ui.busy.size && !waiting) await load();
  }
  following = false;
}

async function loadStats() {
  if (!['apps', 'machines'].includes(ui.page) || !state || !state.items.some((c) => c.state === 'running' && c.engine !== 'k8s')) return;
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

// work() returns the message to show. First the list is read again, then the message comes, so the two
// never say different things.
async function whileBusy(key, value, work) {
  ui.busy.set(key, value);
  ui.trouble.delete(key);
  redraw();
  follow();
  let message = '';
  let problem = '';
  try {
    message = await work();
  } catch (e) {
    problem = e.message;
  }
  await load();
  ui.busy.delete(key);
  if (problem) ui.trouble.set(key, { action: value, text: problem });
  redraw();
  if (problem) toast(problem, true);
  else if (message) toast(message);
}

const DONE = { start: 'Started', stop: 'Stopped', restart: 'Restarted' };

const appAction = (app, action) => whileBusy(`app:${app.key}`, action, async () => {
  await api('POST', '/api/action', { ...groupRef(app), scope: 'group', action });
  return `${DONE[action]} ${app.name}`;
});

const itemAction = (c, action) => whileBusy(`item:${c.id}`, action, async () => {
  await api('POST', '/api/action', { ...ref(c), scope: 'item', action });
  return `${DONE[action]} ${c.service}`;
});

const machine = async (action) => {
  const word = action === 'stop' ? 'Stop' : 'Restart';
  if (action !== 'start' && state.podman.ok && !await ask(`${word} Podman?`, 'Every running Podman container stops.', word)) return undefined;
  return whileBusy('machine', action, async () => {
    await api('POST', `/api/machine/${action}`);
    return `${DONE[action]} Podman`;
  });
};

const forward = (c, f) => whileBusy(`fwd:${f.key}`, 'start', async () => {
  const r = await api('POST', '/api/k8s/forward', { context: c.context, namespace: c.namespace, service: f.service, port: f.port });
  return `${f.service}:${f.port} is now on localhost:${r.localPort}`;
});

async function stopAll() {
  const on = stoppable();
  const full = (a) => (state.servers.length ? `${a.name} on ${a.place}` : a.name);
  if (!on.length || !await ask(`Stop ${on.length === 1 ? full(on[0]) : `${on.length} apps`}?`, on.length === 1 ? 'You can start it again at any time.' : on.map(full).join('\n'), 'Stop')) return undefined;
  ui.stopping = new Set(on.map((app) => app.key));
  return whileBusy('all', 'stop', async () => {
    const problems = [];
    await Promise.all(on.map((app) => api('POST', '/api/action', { ...groupRef(app), scope: 'group', action: 'stop' }).catch((e) => {
      problems.push(`${app.name}: ${e.message}`);
      ui.trouble.set(`app:${app.key}`, { action: 'stop', text: e.message });
    })));
    if (problems.length) throw new Error(problems.join('\n'));
    return on.length === 1 ? `Stopped ${full(on[0])}` : `Stopped ${on.length} apps`;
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
      return tab ? `Opened ${app.name}` : `${app.name} is ready. The browser blocked the new tab, so use Open.`;
    } catch (e) {
      if (tab) tab.close();
      throw e;
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Editor for links and for your own login on an app

let editing = null; // { onSave(body), onDelete(), isLink, before }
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
  field('password').placeholder = entry.hasPassword ? 'Saved, not shown. Leave empty to keep it.' : '';
  $('#categories').replaceChildren(...[...new Set(state.custom.map((l) => l.category).filter(Boolean))].sort().map((c) => h('option', { value: c })));
  chosenIcon = entry.icon || '';
  drawIcons(fallbackIcon);
  $('#editor-delete').hidden = !canDelete;
  editing.before = typed();
  $('#editor').showModal();
  field(isLink && !entry.name ? 'name' : 'url').focus();
}

const typed = () => JSON.stringify([chosenIcon, ...['name', 'category', 'url', 'username', 'password', 'notes'].map((name) => field(name).value)]);
keepTyped($('#editor'), () => Boolean(editing) && typed() !== editing.before);

function editLink(item, prefill) {
  openEditor({
    title: item ? 'Edit link' : 'Add link', entry: item || prefill || {}, isLink: true, canDelete: Boolean(item), fallbackIcon: 'link',
    onSave: (body) => (item ? api('PUT', '/api/vault/custom', { id: item.id, ...body }) : api('POST', '/api/vault/custom', body)),
    onDelete: () => api('DELETE', '/api/vault/custom', { id: item.id }),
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
$('#editor-delete').addEventListener('click', async () => {
  if (await ask('Delete this saved entry?', 'Its address, ID, password and notes are removed from Wharfkey.', 'Delete', { danger: true })) finishEditing(() => editing.onDelete(), 'Deleted');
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
// On a wide window the menu can be made small; theme.js remembers that before the page is drawn.
function drawFold() {
  const small = document.documentElement.classList.contains('rail');
  const text = small ? 'Show the whole menu' : 'Make the menu small';
  $('#fold').replaceChildren(icon(small ? 'unfold' : 'fold'));
  $('#fold').title = text;
  $('#fold').setAttribute('aria-label', text);
}
$('#fold').addEventListener('click', () => {
  const small = !document.documentElement.classList.contains('rail');
  remember('menu', small ? 'small' : 'large');
  window.dispatchEvent(new Event('menu-size'));
  document.documentElement.classList.toggle('rail', small); // also when nothing can be remembered
  drawFold();
});
drawFold();
$('#search-bar').prepend(icon('search'));

// On a narrow window the sidebar slides in over the page.
function menu(open) {
  document.body.classList.toggle('menu-open', open);
  $('#scrim').hidden = !open;
  $('#menu').setAttribute('aria-expanded', String(open));
  if (open) $('#nav a').focus();
}
$('#menu').append(icon('menu'));
$('#menu').addEventListener('click', () => menu(true));
$('#scrim').addEventListener('click', () => menu(false));
document.addEventListener('keydown', (ev) => {
  if (document.querySelector('dialog[open]') || !$('#gate').hidden || ev.ctrlKey || ev.altKey || ev.metaKey) return;
  const typing = ev.target.closest && ev.target.closest('input, textarea, select');
  if (ev.key === '/' && !typing && !$('#search-bar').hidden) {
    ev.preventDefault();
    $('#search').focus();
  } else if (ev.key === 'Escape' && document.body.classList.contains('menu-open')) menu(false);
  else if (ev.key === 'Escape' && !typing && ui.open) go('apps');
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && $('#gate').hidden) load(); // not while signing in: you may just have fetched the password
});
window.addEventListener('hashchange', () => {
  menu(false);
  readHash();
});

readHash();
pass(async () => {
  await load();
  await loadStats();
  setInterval(() => {
    if (!document.hidden && $('#gate').hidden && !waiting) load().then(loadStats);
  }, 5000);
});
