// Small building blocks: elements, icons, toasts, copying, API calls.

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
  pin: [P('M9 3.5h6l-.8 6 3.3 3.2V15h-11v-2.3l3.3-3.2z'), P('M12 15v6')],
  grid: [['rect', { x: 4, y: 4, width: 16, height: 6, rx: 1.5 }], ['rect', { x: 4, y: 14, width: 16, height: 6, rx: 1.5 }]],
  ports: [P('M4 8h12M12 4l4 4-4 4'), P('M20 16H8M12 12l-4 4 4 4')],
  tag: [P('M3.5 12.2V4.5a1 1 0 0 1 1-1h7.7l8.3 8.3a1 1 0 0 1 0 1.4l-7.3 7.3a1 1 0 0 1-1.4 0z'), P('M8 8h.01')],
  layers: [P('M12 3l9 5-9 5-9-5z'), P('M3 12.5l9 5 9-5'), P('M3 17l9 5 9-5')],
  share: [['circle', { cx: 12, cy: 5, r: 2.5 }], ['circle', { cx: 5, cy: 18, r: 2.5 }], ['circle', { cx: 19, cy: 18, r: 2.5 }], P('M10.8 7.2L6.2 15.8M13.2 7.2l4.6 8.6M7.5 18h9')],
  info: [['circle', { cx: 12, cy: 12, r: 9 }], P('M12 11v5.5M12 7.5h.01')],
  signout: [P('M10 4H5v16h5M15 8l4 4-4 4M19 12H9')],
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
export const APP_ICONS = ['globe', 'database', 'server', 'box', 'cluster', 'chart', 'lock', 'key', 'shield', 'user', 'mail', 'message',
  'code', 'terminal', 'git', 'cloud', 'drive', 'folder', 'book', 'sliders', 'bug', 'flask', 'home', 'star', 'link'];


const SVG = 'http://www.w3.org/2000/svg';

export const $ = (sel) => document.querySelector(sel);

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(3)) {
    if (c === null || c === undefined || c === false || c === '') continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function icon(name, cls) {
  const svg = document.createElementNS(SVG, 'svg');
  const attrs = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
  if (cls) svg.setAttribute('class', cls);
  for (const [tag, a] of ICONS[name] || ICONS.link) {
    const el = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(a)) el.setAttribute(k, String(v));
    svg.append(el);
  }
  return svg;
}

export function iconBtn(name, title, onclick, attrs = {}) {
  return h('button', { type: 'button', ...attrs, class: `icon-btn ${attrs.class || ''}`, title, 'aria-label': title, onclick }, icon(name));
}

export function toast(message, isError = false) {
  const el = h('div', { class: `toast${isError ? ' error' : ''}` }, message);
  document.querySelector('#toasts').append(el);
  setTimeout(() => el.remove(), isError ? 9000 : 2500);
}

export async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'X-Portal': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `${res.status} ${res.statusText}`), { status: res.status });
  return data;
}

export async function copy(text, what) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied`);
  } catch {
    toast('The browser blocked copying. Show the value and copy it by hand.', true);
  }
}

// Redraws a region only when what it shows has changed, and keeps keyboard focus where it was.
export function paint(el, signature, build) {
  if (el.paintedAs === signature) return false;
  const active = document.activeElement;
  const focusKey = active && el.contains(active) ? active.dataset.fk : '';
  const caret = focusKey && active.selectionStart; // null for fields without one
  el.replaceChildren(...[build()].flat(3).filter(Boolean));
  el.paintedAs = signature;
  if (focusKey) {
    const again = el.querySelector(`[data-fk="${CSS.escape(focusKey)}"]`);
    if (again) again.focus({ preventScroll: true });
    if (again && Number.isInteger(caret)) again.setSelectionRange(caret, active.selectionEnd);
  }
  return true;
}

export function since(unixSeconds) {
  if (!unixSeconds) return '';
  const s = Math.max(0, Math.floor(Date.now() / 1000 - unixSeconds));
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
}

export function bytes(n) {
  if (n < 1024 ** 2) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

// A dialog that disappears from the page when it closes. Returns { close, el }.
export function dialog(title, content, { actions = [], wide = false, onClose } = {}) {
  const el = h('dialog', { class: wide ? 'wide' : '', 'aria-label': title });
  const close = () => el.close();
  el.append(h('div', { class: 'dialog-body' }, h('div', { class: 'dialog-title' }, h('h2', {}, title), iconBtn('x', 'Close', close)), content,
    actions.length ? h('div', { class: 'dialog-actions' }, h('span', { class: 'spacer' }), actions) : null));
  el.addEventListener('close', () => {
    el.remove();
    if (onClose) onClose();
  });
  document.body.append(el);
  el.showModal();
  return { el, close };
}

export function button(text, onclick, { cls = '', name = '', busy = false, ...attrs } = {}) {
  return h('button', { type: 'button', class: `btn ${cls}`, onclick, ...attrs, disabled: attrs.disabled || busy }, busy ? icon('loader', 'spin') : name ? icon(name) : null, text);
}

export function labelled(text, control, hint) {
  return h('label', { class: 'field' }, h('span', {}, text), control, hint ? h('small', {}, hint) : null);
}

export function options(list, chosen) {
  return list.map(([value, text]) => h('option', { value, selected: value === chosen }, text));
}

export function table(headers, rows) {
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, headers.map((t) => h('th', { scope: 'col' }, t)))), h('tbody', {}, rows)));
}

export function ago(unixSeconds) {
  if (!unixSeconds) return '';
  const days = Math.floor((Date.now() / 1000 - unixSeconds) / 86400);
  if (days < 1) return 'today';
  if (days < 60) return days === 1 ? '1 day ago' : `${days} days ago`;
  return days < 730 ? `${Math.floor(days / 30)} months ago` : `${Math.floor(days / 365)} years ago`;
}
