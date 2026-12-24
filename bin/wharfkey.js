#!/usr/bin/env node
'use strict';
// wharfkey            start it (if needed) and open the page
// wharfkey stop       stop it
// wharfkey status     is it running?
// wharfkey shortcuts  put it on the desktop and in the Start menu (Windows)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createShortcuts } = require('../lib/shortcuts');
const { version } = require('../package.json');

const HELP = `Wharfkey ${version}: one local page for your containers.

Usage: wharfkey [command] [options]

  start             start it if needed, and open the page (the default)
  stop              stop it
  status            is it running?
  shortcuts         Windows: put it on the desktop and in the Start menu
  startup on|off    Windows: start it when you sign in, or not any more

  --port <number>   port of the page (default 9000, or WHARFKEY_PORT)
  --home <folder>   where your data is kept
  --no-open         do not open the browser
  --sign-in         also start the apps chosen in Settings (for your startup shortcut)
  --reset-login     turn the sign-in off, if you forgot the password
  --version, --help

Your links, logins and settings are kept in ${path.join(os.homedir(), '.wharfkey')}
(or in the folder named by WHARFKEY_HOME).`;

function parse(argv) {
  const o = { command: 'start', port: Number(process.env.WHARFKEY_PORT) || 9000, home: '', open: true, signIn: false, resetLogin: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['start', 'stop', 'status', 'shortcuts'].includes(a)) o.command = a;
    else if (a === 'startup') {
      o.command = a;
      o.on = argv[++i];
      if (o.on !== 'on' && o.on !== 'off') throw new Error('Use: wharfkey startup on, or wharfkey startup off');
    } else if (a === '--home') {
      o.home = argv[++i];
      if (!o.home) throw new Error('--home needs a folder');
    }
    else if (a === '--port') {
      o.port = Number(argv[++i]);
      if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) throw new Error('--port needs a number between 1 and 65535');
    } else if (a === '--no-open') o.open = false;
    else if (a === '--sign-in') o.signIn = true;
    else if (a === '--reset-login') o.resetLogin = true;
    else if (a === '--version' || a === '-v') o.command = 'version';
    else if (a === '--help' || a === '-h') o.command = 'help';
    else throw new Error(`Unknown option ${a}. Try: wharfkey --help`);
  }
  return o;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Asks whatever is on that port whether it is Wharfkey, so another program is never stopped by mistake.
async function running(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/session`, { headers: { 'X-Portal': '1' }, signal: AbortSignal.timeout(3000) });
    const info = await res.json();
    return info.app === 'wharfkey' ? info : null;
  } catch {
    return null;
  }
}

function openPage(url) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

async function stop(port) {
  const info = await running(port);
  if (!info) return false;
  // On Windows a killed process leaves its children behind, such as a kubectl port-forward.
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(info.pid), '/T', '/F'], { windowsHide: true });
  else process.kill(info.pid, 'SIGTERM');
  for (let i = 0; i < 25 && await running(port); i++) await sleep(100);
  return true;
}

async function start(o, home) {
  const url = `http://localhost:${o.port}`;
  const already = await running(o.port);
  if (!already) {
    fs.mkdirSync(home, { recursive: true });
    const log = path.join(home, 'wharfkey.log');
    const out = fs.openSync(log, 'w');
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      cwd: home, detached: true, windowsHide: true, stdio: ['ignore', out, out],
      env: { ...process.env, WHARFKEY_HOME: home, PORTAL_PORT: String(o.port), PORTAL_SIGN_IN: o.signIn ? '1' : '0' },
    });
    let ended = false;
    child.on('exit', () => { ended = true; });
    child.on('error', () => { ended = true; });
    let up = null;
    for (let i = 0; i < 60 && !up && !ended; i++) {
      await sleep(200);
      up = await running(o.port);
    }
    if (!up) throw new Error(`Wharfkey did not start. ${fs.readFileSync(log, 'utf8').trim().split('\n').pop() || `See ${log}`}`);
    child.unref();
  }
  console.log(`Wharfkey is ${already ? 'already running' : 'running'} on ${url}`);
  if (o.open && !o.signIn) openPage(url);
}

async function main() {
  const o = parse(process.argv.slice(2));
  const home = path.resolve(o.home || process.env.WHARFKEY_HOME || path.join(os.homedir(), '.wharfkey'));
  if (o.command === 'help') return console.log(HELP);
  if (o.command === 'version') return console.log(version);
  if (o.resetLogin) {
    const file = path.join(home, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete settings.login;
    await stop(o.port);
    fs.writeFileSync(file, JSON.stringify(settings, null, 2));
    console.log('Sign-in is off. Turn it on again in Settings.');
  }
  if (o.command === 'stop') return console.log(await stop(o.port) ? 'Wharfkey stopped.' : 'Wharfkey is not running.');
  if (o.command === 'status') {
    const info = await running(o.port);
    return console.log(info ? `Wharfkey ${info.version} is running on http://localhost:${o.port}` : 'Wharfkey is not running.');
  }
  if (o.command === 'shortcuts') {
    const made = await createShortcuts({ home, port: o.port }).addToMenus();
    return console.log(`Added Wharfkey to ${made.join(' and ')}.`);
  }
  if (o.command === 'startup') {
    await createShortcuts({ home, port: o.port }).setStartup(o.on === 'on');
    return console.log(o.on === 'on' ? 'Wharfkey starts when you sign in.' : 'Wharfkey no longer starts when you sign in.');
  }
  return start(o, home);
}

main().then(() => process.exit(0), (e) => {
  console.error(e.message);
  process.exit(1);
});
