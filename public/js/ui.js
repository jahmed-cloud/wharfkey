// Small building blocks: elements, icons, toasts, copying, API calls.

import { FILLED, ICONS } from './icons.js';

export const APP_ICONS = ['globe', 'database', 'server', 'box', 'cluster', 'chart', 'lock', 'key', 'shield', 'user', 'mail', 'message',
  'code', 'terminal', 'git', 'cloud', 'drive', 'folder', 'book', 'sliders', 'bug', 'flask', 'home', 'star', 'link'];


const SVG = 'http://www.w3.org/2000/svg';

export const $ = (sel) => document.querySelector(sel);

// Small choices of this browser. Storage can be switched off; then they last until the page is closed.
const forNow = new Map();
export function remembered(name) {
  try {
    return localStorage.getItem(name) || forNow.get(name) || '';
  } catch {
    return forNow.get(name) || '';
  }
}
export function remember(name, value) {
  try {
    if (value) localStorage.setItem(name, value);
    else localStorage.removeItem(name);
    forNow.delete(name);
  } catch {
    forNow.set(name, value);
  }
}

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

export function icon(name, cls, filled = false) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 -960 960 960');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  if (cls) svg.setAttribute('class', cls);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', (filled && FILLED[name]) || ICONS[name] || ICONS.link);
  svg.append(path);
  return svg;
}

export function iconBtn(name, title, onclick, attrs = {}) {
  return h('button', { type: 'button', ...attrs, class: `icon-btn ${attrs.class || ''}`, title, 'aria-label': title, onclick }, icon(name));
}

// Shown again for every message, because only the newest layer is above an open dialog.
export function toast(message, isError = false) {
  const box = $('#toasts');
  for (const old of box.children) if (old.textContent === message) old.remove(); // the same again: once is enough
  const el = h('div', { class: `toast${isError ? ' error' : ''}`, title: 'Click to close', onclick: () => el.remove() }, message);
  if (box.matches(':popover-open')) box.hidePopover();
  box.showPopover();
  box.append(el);
  setTimeout(() => el.remove(), isError ? 9000 : 3000);
}

// These answer with the second half of the session (see src/auth.rs). The cookie also goes to every other
// port of localhost; what this page stores does not.
const NEW_SESSION = new Set(['/api/session', '/api/setup', '/api/settings/login']);

export async function api(method, path, body, seconds = 0) {
  const key = remembered('session-key');
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { 'X-Portal': '1', ...(key ? { 'X-Wharfkey-Key': key } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: seconds ? AbortSignal.timeout(seconds * 1000) : undefined,
    });
  } catch (e) {
    throw new Error(e.name === 'TimeoutError' ? 'Wharfkey took too long to answer.' : 'Wharfkey does not answer.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `${res.status} ${res.statusText}`), { status: res.status });
  if (method !== 'GET' && NEW_SESSION.has(path)) remember('session-key', data.key || '');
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

// Is some text in here selected? Then somebody is about to copy it.
export function holdsSelection(el) {
  const s = getSelection();
  return Boolean(el && s && !s.isCollapsed && el.contains(s.anchorNode));
}

// Finds the same control again after a redraw: by its own key, or else by what it says.
function placeOf(el, control) {
  const { fk } = control.dataset;
  if (fk) return () => el.querySelector(`[data-fk="${CSS.escape(fk)}"]`);
  const says = (x) => x.getAttribute('aria-label') || x.textContent;
  const same = () => [...el.querySelectorAll(control.tagName)].filter((x) => says(x) === says(control));
  const at = same().indexOf(control);
  return () => same()[at];
}

// Redraws a region only when what it shows has changed, and keeps keyboard focus and sideways
// scrolling where they were.
export function paint(el, signature, build) {
  if (el.paintedAs === signature) return false;
  const active = document.activeElement;
  const find = active && active !== el && el.contains(active) ? placeOf(el, active) : null;
  const caret = find && active.selectionStart; // null for fields without one
  const aside = [...el.querySelectorAll('.table-wrap')].map((t) => t.scrollLeft);
  el.replaceChildren(...[build()].flat(3).filter(Boolean));
  el.paintedAs = signature;
  if (aside.some(Boolean)) el.querySelectorAll('.table-wrap').forEach((t, i) => { t.scrollLeft = aside[i] || 0; });
  if (find) {
    const again = find();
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

// Asks before Escape throws away what was typed. changed() says whether there is anything to lose.
export function keepTyped(el, changed) {
  const leave = async () => {
    if (!changed() || await ask('Close without saving?', 'What you changed here is lost.', 'Close', { danger: true })) el.close();
  };
  el.addEventListener('cancel', (ev) => {
    if (ev.target !== el || !changed()) return;
    ev.preventDefault();
    leave();
  });
  return leave;
}

// A dialog that disappears from the page when it closes. Returns { close, el }.
export function dialog(title, content, { actions = [], cls = '', wide = false, onClose, changed } = {}) {
  const el = h('dialog', { class: `${cls}${wide ? ' wide' : ''}`, 'aria-label': title });
  const close = () => el.close();
  const leave = changed ? keepTyped(el, changed) : close;
  el.append(h('div', { class: 'dialog-body' }, h('div', { class: 'dialog-title' }, h('h2', {}, title), cls === 'ask' ? null : iconBtn('x', 'Close', leave)), content,
    actions.length ? h('div', { class: 'dialog-actions' }, h('span', { class: 'spacer' }), actions) : null));
  el.addEventListener('close', () => {
    el.remove();
    if (onClose) onClose();
  });
  document.body.append(el);
  el.showModal();
  return { el, close };
}

// Asks before something is changed. Answers true or false; closing it any other way means no.
export function ask(title, text, action, { danger = false } = {}) {
  return new Promise((answer) => {
    let yes = false;
    const box = dialog(title, String(text).split('\n\n').map((p) => h('p', { class: 'ask-text' }, p)), {
      cls: 'ask', onClose: () => answer(yes),
      actions: [button('Cancel', () => box.close(), { cls: 'quiet', autofocus: danger }), button(action, () => {
        yes = true;
        box.close();
      }, { cls: danger ? 'primary danger' : 'primary', autofocus: !danger })],
    });
  });
}

// Asks for one line of text. Answers null when it is cancelled.
export function askText(title, label, value, action) {
  return new Promise((answer) => {
    let result = null;
    const input = h('input', { value, autocomplete: 'off', spellcheck: 'false', autofocus: true });
    const form = h('form', { class: 'form', id: 'ask-form', onsubmit: (ev) => {
      ev.preventDefault();
      result = input.value.trim();
      box.close();
    } }, labelled(label, input));
    const box = dialog(title, form, { cls: 'ask', onClose: () => answer(result), actions: [button('Cancel', () => box.close(), { cls: 'quiet' }), h('button', { class: 'btn primary', type: 'submit', form: 'ask-form' }, action)] });
    input.select();
  });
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

// Material's ripple: a soft circle from where a control is pressed.
document.addEventListener('pointerdown', (ev) => {
  const el = ev.target.closest && ev.target.closest('.btn, .icon-btn, .segments button, .tabs button, .icon-grid button, #nav a, .pinned a, .choice');
  if (!el || el.disabled || ev.button || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const box = el.getBoundingClientRect();
  const size = 2 * Math.hypot(box.width, box.height);
  const drop = h('span', { class: 'ripple', 'aria-hidden': 'true' });
  Object.assign(drop.style, { width: `${size}px`, height: `${size}px`, left: `${ev.clientX - box.left - size / 2}px`, top: `${ev.clientY - box.top - size / 2}px` });
  drop.addEventListener('animationend', () => drop.remove());
  el.append(drop);
});
