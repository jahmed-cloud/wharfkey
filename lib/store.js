'use strict';
// Plain-JSON storage next to the portal: vault.json (your saved links and logins, plain text,
// test credentials only) and settings.json (which sources to read).

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');

const ICON_NAMES = new Set([
  '', 'globe', 'database', 'server', 'box', 'chart', 'lock', 'key', 'mail', 'code', 'terminal', 'git', 'cloud',
  'book', 'sliders', 'user', 'shield', 'folder', 'link', 'cluster', 'drive', 'message', 'bug', 'star', 'home', 'flask',
]);
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

function validKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= 400 && !BAD_KEYS.has(key) && !/[\u0000-\u001f]/.test(key);
}

function cleanEntry(body) {
  const pick = (k, max = 2000) => (typeof body[k] === 'string' ? body[k].slice(0, max) : '');
  const icon = typeof body.icon === 'string' && ICON_NAMES.has(body.icon) ? body.icon : '';
  return { url: pick('url'), username: pick('username'), password: pick('password'), notes: pick('notes', 10000), icon };
}

function createStore({ vaultFile, settingsFile }) {
  const vault = readJson(vaultFile, {});
  vault.apps = vault.apps && typeof vault.apps === 'object' ? vault.apps : {};
  vault.custom = Array.isArray(vault.custom) ? vault.custom : [];
  const settings = readJson(settingsFile, {});
  settings.kube = settings.kube || {};
  settings.kube.contexts = settings.kube.contexts || {};
  settings.kube.showSystemNamespaces = Boolean(settings.kube.showSystemNamespaces);

  return {
    vault,
    settings,
    async setApp(key, body) {
      if (!validKey(key)) throw new Error('bad key');
      const entry = cleanEntry(body);
      if (Object.values(entry).some(Boolean)) vault.apps[key] = entry;
      else delete vault.apps[key];
      await writeJson(vaultFile, vault);
    },
    async deleteApp(key) {
      if (!validKey(key)) throw new Error('bad key');
      delete vault.apps[key];
      await writeJson(vaultFile, vault);
    },
    async addCustom(body) {
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
      if (!name) throw new Error('Give the link a name');
      const item = { id: crypto.randomUUID(), name, ...cleanEntry(body) };
      vault.custom.push(item);
      await writeJson(vaultFile, vault);
      return item;
    },
    async updateCustom(id, body) {
      const idx = vault.custom.findIndex((c) => c.id === id);
      if (idx < 0) throw new Error('not found');
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
      vault.custom[idx] = { id, name: name || vault.custom[idx].name, ...cleanEntry(body) };
      await writeJson(vaultFile, vault);
      return vault.custom[idx];
    },
    async deleteCustom(id) {
      const idx = vault.custom.findIndex((c) => c.id === id);
      if (idx < 0) throw new Error('not found');
      vault.custom.splice(idx, 1);
      await writeJson(vaultFile, vault);
    },
    async setKubeSettings(body) {
      if (body && typeof body.contexts === 'object' && body.contexts) {
        for (const [name, on] of Object.entries(body.contexts)) {
          if (validKey(name) && typeof on === 'boolean') settings.kube.contexts[name] = on;
        }
      }
      if (body && typeof body.showSystemNamespaces === 'boolean') settings.kube.showSystemNamespaces = body.showSystemNamespaces;
      await writeJson(settingsFile, settings);
    },
  };
}

module.exports = { createStore, ICON_NAMES };
