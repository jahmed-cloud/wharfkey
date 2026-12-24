'use strict';
// Programs on this PC that listen on a TCP port, outside of Podman/Docker port forwarding.

const { run } = require('./util');
const { listeningSockets } = require('./net-tools');

const SKIP = new Set(['system', 'idle', 'svchost', 'lsass', 'wininit', 'services', 'spoolsv', 'smss', 'csrss',
  'winlogon', 'gvproxy', 'wslrelay', 'win-sshproxy', 'wslservice', 'vmmem', 'vmcompute', 'msedgewebview2', 'searchhost',
  'lsaiso', 'msmpeng', 'nissrv', 'mdnsresponder', 'dashost', 'audiodg', 'wudfhost', 'sihost', 'com.docker.backend',
  'com.docker.proxy', 'vpnkit', 'docker desktop']);

// Only the columns that are needed: asking for whole objects takes seconds.
const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
@{
  processes = @(Get-CimInstance -Query 'SELECT ProcessId, Name, CommandLine FROM Win32_Process' | ForEach-Object { ,@($_.ProcessId, $_.Name, $_.CommandLine) })
  services = @(Get-CimInstance -Query "SELECT Name, ProcessId FROM Win32_Service WHERE State='Running'" | ForEach-Object { ,@($_.ProcessId, $_.Name) })
} | ConvertTo-Json -Compress -Depth 4
`;

function createListeners({ ownPort }) {
  let cache = { at: 0, data: null };
  return async function list(force) {
    if (!force && cache.data && Date.now() - cache.at < 30000) return cache.data;
    const [sockets, r] = await Promise.all([
      listeningSockets(),
      run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], { timeout: 30000 }),
    ]);
    let info;
    try {
      info = JSON.parse(r.out);
    } catch {
      throw new Error('Could not read the list of programs from Windows');
    }
    const processes = new Map(info.processes.map(([pid, name, cmd]) => [pid, { name, cmd }]));
    const services = new Map(info.services);
    const rows = sockets.filter((s) => s.port < 49152).map((s) => ({ ...s, ...processes.get(s.pid), service: services.get(s.pid) }));
    const byKey = new Map();
    for (const x of rows) {
      const proc = String(x.name || '').replace(/\.exe$/i, '');
      if (!x.pid || x.pid === 4 || SKIP.has(proc.toLowerCase())) continue;
      if (x.port === ownPort && x.pid === process.pid) continue;
      const key = `${x.pid}:${x.port}`;
      const local = ['127.0.0.1', '::1'].includes(x.address);
      const prev = byKey.get(key);
      if (prev) {
        prev.lanExposed ||= !local;
        continue;
      }
      byKey.set(key, {
        pid: x.pid,
        port: x.port,
        name: proc || `pid ${x.pid}`,
        cmd: String(x.cmd || '').slice(0, 300),
        service: x.service || '',
        lanExposed: !local,
        url: `http://localhost:${x.port}`,
      });
    }
    const data = [...byKey.values()].sort((a, b) => a.port - b.port);
    cache = { at: Date.now(), data };
    return data;
  };
}

module.exports = { createListeners };
