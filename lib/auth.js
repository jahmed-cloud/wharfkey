'use strict';
// Optional sign-in. The password is never stored, only a salted scrypt hash of it.

const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);
const DAY = 24 * 60 * 60000;
const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const hash = async (password, salt) => (await scrypt(password.normalize('NFKC'), Buffer.from(salt, 'hex'), 32, { N: 32768, maxmem: 64 * 1024 * 1024 })).toString('hex');
const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());

function createAuth({ store, now = Date.now }) {
  const sessions = new Map(); // token -> last used
  let misses = 0;
  let blockedUntil = 0;
  const login = () => store.settings.login;

  async function matches(user, password) {
    if (now() < blockedUntil) throw bad(`Too many tries. Wait ${Math.ceil((blockedUntil - now()) / 1000)} seconds.`, 429);
    const ok = typeof user === 'string' && typeof password === 'string' && password.length <= 1000
      && same(await hash(password, login().salt), login().hash) && same(user.trim().toLowerCase(), login().user.toLowerCase());
    if (ok) misses = 0;
    else if (++misses >= 5) {
      misses = 0;
      blockedUntil = now() + 30000;
    }
    return ok;
  }

  function newSession() {
    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(token, now());
    if (sessions.size > 100) sessions.delete(sessions.keys().next().value);
    return token;
  }

  return {
    required: () => Boolean(login()),
    // Every use keeps a session alive for another day.
    allows(token) {
      if (!login()) return true;
      const used = token && sessions.get(token);
      if (!used || now() - used > DAY) return false;
      sessions.set(token, now());
      return true;
    },
    async signIn(user, password) {
      if (!login()) throw bad('Sign-in is off');
      if (!(await matches(user, password))) throw bad('Wrong ID or password', 401);
      return newSession();
    },
    signOut: (token) => sessions.delete(token),
    // Turning sign-in on, changing it or turning it off (user = ''). Needs the current password once one is set.
    async change({ user, password, current }) {
      if (login() && !(await matches(login().user, current))) throw bad('The current password is wrong', 403);
      if (!user) {
        await store.setLogin(null);
        sessions.clear();
        return '';
      }
      if (typeof user !== 'string' || user.trim().length > 100) throw bad('That ID is too long');
      if (typeof password !== 'string' || password.length < 8) throw bad('Use a password of at least 8 characters');
      const salt = crypto.randomBytes(16).toString('hex');
      await store.setLogin({ user: user.trim(), salt, hash: await hash(password, salt) });
      sessions.clear(); // signs out everyone else
      return newSession();
    },
  };
}

module.exports = { createAuth };
