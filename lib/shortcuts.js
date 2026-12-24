'use strict';
// Windows shortcuts: desktop, Start menu, and the Startup folder that runs things at sign-in.

const fs = require('node:fs/promises');
const path = require('node:path');
const { run } = require('./util');

const BIN = path.join(__dirname, '..', 'bin', 'wharfkey.js');
const ICON = path.join(__dirname, '..', 'public', 'wharfkey.ico');
const FILE = 'Wharfkey.lnk';

// Values travel in environment variables, so no path can be mistaken for a command.
const CREATE = `
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:WK_FILE)
$s.TargetPath = $env:WK_TARGET; $s.Arguments = $env:WK_ARGS; $s.WorkingDirectory = $env:WK_HOME
$s.IconLocation = $env:WK_ICON; $s.Description = 'Your containers, addresses and test logins on one page'; $s.WindowStyle = 7
$s.Save()`;

function createShortcuts({ home, port = 9000, exec = run, platform = process.platform, folders }) {
  const supported = platform === 'win32';
  const all = process.env.WHARFKEY_SHORTCUT_DIR; // puts every shortcut in one folder, for trying out the installer
  let known = folders || (all ? { desktop: all, programs: all, startup: all } : null);
  const powershell = (command, env) => exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { timeout: 30000, env });

  // Asked from Windows, because the desktop is often moved to OneDrive.
  async function find() {
    if (!supported) throw Object.assign(new Error('Shortcuts are only made on Windows'), { status: 400 });
    if (!known) {
      const r = await powershell("[Console]::OutputEncoding = [Text.Encoding]::UTF8; foreach ($n in 'Desktop','Programs','Startup') { [Environment]::GetFolderPath($n) }");
      const [desktop, programs, startup] = r.out.split(/\r?\n/);
      if (!startup) throw new Error('Windows did not say where shortcuts go');
      known = { desktop, programs, startup };
    }
    return known;
  }

  async function create(folder, extra = '') {
    await fs.mkdir(home, { recursive: true });
    const r = await powershell(CREATE, {
      WK_FILE: path.join(folder, FILE), WK_TARGET: process.execPath, WK_HOME: home, WK_ICON: ICON,
      WK_ARGS: `"${BIN}" --home "${home}" --port ${port}${extra}`,
    });
    if (r.code !== 0) throw new Error(r.err.trim() || 'Windows could not create the shortcut');
  }

  return {
    async addToMenus() {
      const f = await find();
      await create(f.desktop);
      await create(f.programs);
      return ['the desktop', 'the Start menu'];
    },
    async startup() {
      if (!supported) return { supported, on: false };
      const on = await find().then((f) => fs.access(path.join(f.startup, FILE))).then(() => true, () => false);
      return { supported, on };
    },
    async setStartup(on) {
      const f = await find();
      if (on) await create(f.startup, ' --sign-in');
      else await fs.rm(path.join(f.startup, FILE), { force: true });
    },
  };
}

module.exports = { createShortcuts };
