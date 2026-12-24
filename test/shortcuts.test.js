'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createShortcuts } = require('../lib/shortcuts');
const { run } = require('../lib/util');

test('shortcuts point at this copy and its data, and the startup one can be taken away', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wharfkey & 'co' "));
  const folders = Object.fromEntries(['desktop', 'programs', 'startup'].map((n) => [n, path.join(dir, n)]));
  Object.values(folders).forEach((f) => fs.mkdirSync(f));
  const home = path.join(dir, 'my data');
  const s = createShortcuts({ home, port: 9005, folders });
  await Promise.all([s.addToMenus(), s.setStartup(true)]);
  assert.ok(fs.existsSync(path.join(folders.desktop, 'Wharfkey.lnk')) && fs.existsSync(path.join(folders.programs, 'Wharfkey.lnk')));
  assert.deepEqual(await s.startup(), { supported: true, on: true });
  const r = await run('powershell.exe', ['-NoProfile', '-Command', '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:F); $s.TargetPath; $s.Arguments'], { env: { F: path.join(folders.startup, 'Wharfkey.lnk') } });
  const [target, args] = r.out.trim().split(/\r?\n/);
  assert.equal(target.toLowerCase(), process.execPath.toLowerCase());
  assert.equal(args, `"${path.join(__dirname, '..', 'bin', 'wharfkey.js')}" --home "${home}" --port 9005 --sign-in`);
  await s.setStartup(false);
  assert.deepEqual(await s.startup(), { supported: true, on: false });
  fs.rmSync(dir, { recursive: true });
});

test('other systems are told apart', async () => {
  const s = createShortcuts({ home: '/x', platform: 'linux' });
  assert.deepEqual(await s.startup(), { supported: false, on: false });
  await assert.rejects(s.setStartup(true), /only made on Windows/);
});
