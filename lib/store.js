'use strict';
// Plain-JSON storage next to the app: vault.json (your saved links and logins, plain text, test
// credentials only) and settings.json (sources, pins, what starts at sign-in).

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');

const ICON_NAMES = new Set([
  '', 'globe', 'database', 'server', 'box', 'chart', 'lock', 'key', 'mail', 'code', 'terminal', 'git', 'cloud',
  'book', 'sliders', 'user', 'shield', 'folder', 'link', 'cluster', 'drive', 'message', 'bug', 'star', 'home', 'flask',
]);
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// show: visible at once. click: hidden until you click the eye. never: not even sent to the page.
const PASSWORDS = new Set(['show', 'click', 'never']);

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return fallback; // first run
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    // Never overwrite a file we could not read: keep it next to the new one.
    fs.copyFileSync(file, `${file}.unreadable-${Date.now()}`);
    return fallback;
  }
}

function validKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= 400 && !BAD_KEYS.has(key) && !/[\u0000-\u001f]/.test(key);
}

// "localhost:3000" becomes http://localhost:3000. Anything but http(s) is refused, so a saved
// link can never run code when it is clicked.
function cleanUrl(raw) {
  let text = typeof raw === 'string' ? raw.trim().slice(0, 2000) : '';
  if (!text) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw bad('That URL is not valid. Try something like http://localhost:3000');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw bad('A URL must start with http:// or https://. Put other addresses in the notes.');
  return text;
}

function cleanEntry(body) {
  const pick = (k, max = 2000) => (typeof body[k] === 'string' ? body[k].slice(0, max) : '');
  return {
    url: cleanUrl(body.url),
    username: pick('username'),
    password: pick('password'),
    notes: pick('notes', 10000),
    icon: ICON_NAMES.has(body.icon) ? body.icon : '',
  };
}

function cleanLink(body, fallbackName = '') {
  const name = (typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '') || fallbackName;
  if (!name) throw bad('Give the link a name');
  return { name, category: typeof body.category === 'string' ? body.category.trim().slice(0, 60) : '', ...cleanEntry(body) };
}

function createStore({ vaultFile, settingsFile }) {
  const rawVault = readJson(vaultFile, {});
  const vault = { apps: isObject(rawVault.apps) ? rawVault.apps : {}, custom: Array.isArray(rawVault.custom) ? rawVault.custom : [] };
  const raw = readJson(settingsFile, {});
  const strings = (list) => (Array.isArray(list) ? [...new Set(list.filter(validKey))] : []);
  const settings = {
    kube: { contexts: isObject(raw.kube && raw.kube.contexts) ? raw.kube.contexts : {}, showSystemNamespaces: Boolean(raw.kube && raw.kube.showSystemNamespaces) },
    pins: strings(raw.pins),
    autostart: { podman: Boolean(raw.autostart && raw.autostart.podman), apps: strings(raw.autostart && raw.autostart.apps) },
    setupDone: Boolean(raw.setupDone),
    passwords: PASSWORDS.has(raw.passwords) ? raw.passwords : 'click',
    login: isObject(raw.login) && raw.login.user && raw.login.salt && raw.login.hash ? raw.login : null,
    servers: Array.isArray(raw.servers) ? raw.servers.filter((s) => isObject(s) && /^[0-9a-f]{8}$/.test(s.id) && s.host) : [],
  };

  // One write at a time, through a temporary file, so a crash never leaves half a file.
  let queue = Promise.resolve();
  function write(file, value) {
    const text = JSON.stringify(value, null, 2);
    const job = queue.then(async () => {
      await fsp.writeFile(`${file}.tmp`, text, 'utf8');
      await fsp.rename(`${file}.tmp`, file);
    });
    queue = job.catch(() => {});
    return job;
  }
  const saveVault = () => write(vaultFile, vault);
  const saveSettings = () => write(settingsFile, settings);
  const toggle = (list, key, on) => {
    const at = list.indexOf(key);
    if (on && at < 0) list.push(key);
    if (!on && at >= 0) list.splice(at, 1);
  };
  // While passwords are never shown, a form cannot send back the one it was not given. Keep it.
  const keepHidden = (entry, old) => (settings.passwords === 'never' && old && !entry.password ? { ...entry, password: old.password } : entry);
  const indexOfLink = (id) => {
    const at = vault.custom.findIndex((c) => c.id === id);
    if (at < 0) throw bad('That link no longer exists', 404);
    return at;
  };

  return {
    vault,
    settings,
    async setApp(key, body) {
      if (!validKey(key)) throw bad('bad key');
      const entry = keepHidden(cleanEntry(body), vault.apps[key]);
      if (Object.values(entry).some(Boolean)) vault.apps[key] = entry;
      else delete vault.apps[key];
      await saveVault();
    },
    async deleteApp(key) {
      if (!validKey(key)) throw bad('bad key');
      delete vault.apps[key];
      await saveVault();
    },
    async addCustom(body) {
      const item = { id: crypto.randomUUID(), ...cleanLink(body) };
      vault.custom.push(item);
      await saveVault();
      return item;
    },
    async updateCustom(id, body) {
      const at = indexOfLink(id);
      vault.custom[at] = { id, ...keepHidden(cleanLink(body, vault.custom[at].name), vault.custom[at]) };
      await saveVault();
      return vault.custom[at];
    },
    async deleteCustom(id) {
      vault.custom.splice(indexOfLink(id), 1);
      toggle(settings.pins, `link:${id}`, false);
      await saveVault();
      await saveSettings();
    },
    async setKubeSettings(body) {
      if (isObject(body.contexts)) {
        for (const [name, on] of Object.entries(body.contexts)) if (validKey(name) && typeof on === 'boolean') settings.kube.contexts[name] = on;
      }
      if (typeof body.showSystemNamespaces === 'boolean') settings.kube.showSystemNamespaces = body.showSystemNamespaces;
      await saveSettings();
    },
    async setPin(key, on) {
      if (!validKey(key)) throw bad('bad key');
      toggle(settings.pins, key, Boolean(on));
      await saveSettings();
    },
    async setAutostart(body) {
      if (typeof body.podman === 'boolean') settings.autostart.podman = body.podman;
      if (body.key !== undefined) {
        if (!validKey(body.key) || /^(k8s:|srv-)/.test(body.key)) throw bad('bad key');
        toggle(settings.autostart.apps, body.key, Boolean(body.on));
      }
      await saveSettings();
    },
    async setPasswords(mode) {
      if (!PASSWORDS.has(mode)) throw bad('unknown choice');
      settings.passwords = mode;
      await saveSettings();
    },
    async setLogin(login) {
      settings.login = login;
      await saveSettings();
    },
    async finishSetup() {
      settings.setupDone = true;
      await saveSettings();
    },
    async addServer(server) {
      const added = { id: crypto.randomBytes(4).toString('hex'), ...server };
      settings.servers.push(added);
      await saveSettings();
      return added;
    },
    async removeServer(id) {
      settings.servers = settings.servers.filter((s) => s.id !== id);
      settings.pins = settings.pins.filter((k) => !k.startsWith(`srv-${id}:`));
      await saveSettings();
    },
    backup() {
      return { app: 'wharfkey', version: 1, exportedAt: new Date().toISOString(), apps: vault.apps, links: vault.custom };
    },
    // Adds to what is there. Everything is checked first, so a bad file changes nothing.
    async restore(body) {
      if (!isObject(body) || body.app !== 'wharfkey' || !isObject(body.apps) || !Array.isArray(body.links)) throw bad('That is not a Wharfkey backup file');
      const apps = Object.entries(body.apps).filter(([k, v]) => validKey(k) && isObject(v)).map(([k, v]) => [k, cleanEntry(v)]);
      const links = body.links.filter(isObject).map((l) => ({ id: UUID.test(l.id) ? l.id : crypto.randomUUID(), ...cleanLink(l, 'Unnamed link') }));
      if (apps.length + links.length > 2000) throw bad('That file has too many entries');
      for (const [k, v] of apps) vault.apps[k] = v;
      for (const link of links) {
        const at = vault.custom.findIndex((c) => c.id === link.id);
        if (at < 0) vault.custom.push(link);
        else vault.custom[at] = link;
      }
      await saveVault();
      return { apps: apps.length, links: links.length };
    },
  };
}

module.exports = { createStore, cleanUrl };
