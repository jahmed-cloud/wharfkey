'use strict';
// Programs on this PC that listen on a TCP port, outside of Podman/Docker port forwarding.

const { run } = require('./util');

const SKIP = new Set(['system', 'idle', 'svchost', 'lsass', 'wininit', 'services', 'spoolsv', 'smss', 'csrss',
  'winlogon', 'gvproxy', 'wslrelay', 'win-sshproxy', 'wslservice', 'vmmem', 'vmcompute', 'msedgewebview2', 'searchhost',
  'lsaiso', 'msmpeng', 'nissrv', 'mdnsresponder', 'dashost', 'audiodg', 'wudfhost', 'sihost', 'com.docker.backend',
  'com.docker.proxy', 'vpnkit', 'docker desktop']);

const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$conns = Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -lt 49152 }
$pids = $conns.OwningProcess | Sort-Object -Unique
$procs = @{}
foreach ($p in Get-CimInstance Win32_Process -Filter ("ProcessId=" + ($pids -join " OR ProcessId="))) { $procs[[int]$p.ProcessId] = $p }
$svc = @{}
foreach ($s in Get-CimInstance Win32_Service -Filter "State='Running'") { $svc[[int]$s.ProcessId] = $s.Name }
$conns | ForEach-Object {
  $p = $procs[[int]$_.OwningProcess]
  [pscustomobject]@{ address = $_.LocalAddress; port = $_.LocalPort; pid = $_.OwningProcess; name = $p.Name; cmd = $p.CommandLine; service = $svc[[int]$_.OwningProcess] }
} | ConvertTo-Json -Compress
`;

function createListeners({ ownPort }) {
  let cache = { at: 0, data: null };
  return async function list(force) {
    if (!force && cache.data && Date.now() - cache.at < 30000) return cache.data;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], { timeout: 30000 });
    let rows = [];
    try {
      rows = JSON.parse(r.out || '[]');
      if (!Array.isArray(rows)) rows = [rows];
    } catch {
      rows = [];
    }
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
