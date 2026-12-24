// The two screens that come before the app: first-time setup, and sign-in.

import { $, api, h, toast } from './ui.js';

export const PASSWORD_MODES = [
  ['show', 'Show them', 'Visible straight away, for quick logins. Only for test servers and your own test PC.'],
  ['click', 'Hide until I click', 'Hidden behind dots, with a button to show or copy.'],
  ['never', 'Never show them', 'Passwords and other secrets are not sent to the page at all. Recommended for production.'],
];

export function passwordChoices(chosen, onchange) {
  return h('div', { class: 'choices', role: 'radiogroup', 'aria-label': 'Passwords' }, PASSWORD_MODES.map(([value, title, text]) => h('label', { class: 'choice' },
    h('input', { type: 'radio', name: 'passwords', value, checked: chosen === value, onchange: () => onchange(value) }),
    h('span', {}, h('b', {}, title), h('small', {}, text)))));
}

function show(content) {
  document.body.classList.add('gated');
  $('#gate').hidden = false;
  $('#gate').replaceChildren(h('div', { class: 'gate-box' }, h('div', { class: 'gate-brand' }, h('img', { src: 'favicon.svg', alt: '', width: 28, height: 28 }), 'Wharfkey'), content));
}

function hide() {
  document.body.classList.remove('gated');
  $('#gate').hidden = true;
  $('#gate').replaceChildren();
}

function signIn(done) {
  const problem = h('p', { class: 'bad', role: 'alert' });
  const form = h('form', {}, h('h1', {}, 'Sign in'),
    h('label', { class: 'field' }, h('span', {}, 'ID'), h('input', { name: 'user', autocomplete: 'username', required: true })),
    h('label', { class: 'field' }, h('span', {}, 'Password'), h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true })),
    problem, h('button', { class: 'btn primary', type: 'submit' }, 'Sign in'),
    h('p', { class: 'hint' }, 'Forgot it? Run wharfkey --reset-login on this PC.'));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const { user, password } = form.elements;
    try {
      await api('POST', '/api/session', { user: user.value, password: password.value });
      hide();
      done();
    } catch (e) {
      problem.textContent = e.message;
      password.select();
    }
  });
  show(form);
  form.elements.user.focus();
}

function setup(done) {
  const problem = h('p', { class: 'bad', role: 'alert' });
  let mode = 'show';
  const modes = h('div', {});
  const drawModes = () => modes.replaceChildren(passwordChoices(mode, (v) => { mode = v; }));
  const login = h('div', { class: 'two', hidden: true },
    h('label', { class: 'field' }, h('span', {}, 'ID'), h('input', { name: 'user', autocomplete: 'username' })),
    h('label', { class: 'field' }, h('span', {}, 'Password'), h('input', { name: 'password', type: 'password', autocomplete: 'new-password', minlength: 8 }), h('small', {}, 'At least 8 characters')));
  const needLogin = h('input', { type: 'checkbox', role: 'switch', onchange: () => { login.hidden = !needLogin.checked; } });
  const use = (value, title, text) => h('label', { class: 'choice big' },
    h('input', { type: 'radio', name: 'use', value, checked: value === 'own', onchange: () => {
      mode = value === 'own' ? 'show' : 'never';
      needLogin.checked = value !== 'own';
      login.hidden = !needLogin.checked;
      drawModes();
    } }), h('span', {}, h('b', {}, title), h('small', {}, text)));
  const form = h('form', {}, h('h1', {}, 'How is this PC used?'),
    h('p', { class: 'hint' }, 'This fills in the choices below. You can change all of them later in Settings.'),
    h('div', { class: 'choices', role: 'radiogroup', 'aria-label': 'How is this PC used?' },
      use('own', 'My own PC, for tests and development', 'Only you use it, and the logins are test logins.'),
      use('shared', 'A shared or production machine', 'Other people use it, or it holds real logins.')),
    h('h2', {}, 'Passwords found in your containers'), modes,
    h('h2', {}, 'Sign-in to Wharfkey'),
    h('label', { class: 'switch' }, needLogin, h('span', {}, 'Ask for an ID and password')),
    h('p', { class: 'hint' }, 'Not needed on your own PC: the page can only be opened from this machine.'), login,
    problem, h('button', { class: 'btn primary', type: 'submit' }, 'Start using Wharfkey'));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const { user, password } = form.elements;
    if (needLogin.checked && !user.value.trim()) {
      problem.textContent = 'Choose an ID, or turn sign-in off.';
      return user.focus();
    }
    try {
      await api('POST', '/api/setup', { passwords: mode, ...(needLogin.checked ? { login: { user: user.value, password: password.value } } : {}) });
      hide();
      return done();
    } catch (e) {
      problem.textContent = e.message;
      return undefined;
    }
  });
  drawModes();
  show(form);
}

// Calls done() once the app may be shown: at once, after signing in, or after the first setup.
export async function pass(done) {
  let s;
  try {
    s = await api('GET', '/api/session');
  } catch (e) {
    toast(e.message, true);
    setTimeout(() => pass(done), 3000);
    return;
  }
  if (!s.signedIn) signIn(() => pass(done));
  else if (!s.setupDone) setup(done);
  else {
    hide();
    done();
  }
}
