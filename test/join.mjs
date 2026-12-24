// Runs the command from "Add a machine" for real, with the files of a release. It installs Wharfkey and
// makes it start by itself, so it only runs on a machine for testing.
//   node test/join.mjs release
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

if (!process.env.CI) throw new Error('This is for the build machine only.');
const files = path.resolve(process.argv[2]);
const system = { win32: 'windows-x64.exe', darwin: `macos-${process.arch}`, linux: `linux-${process.arch}` }[process.platform];
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wharfkey-join-'));
const portalProgram = path.join(temp, process.platform === 'win32' ? 'portal.exe' : 'portal');
fs.copyFileSync(path.join(files, `wharfkey-${system}`), portalProgram);
fs.chmodSync(portalProgram, 0o755);
const say = (what) => console.log(`ok   ${what}`);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

let damage = false;
const web = http.createServer((q, r) => {
  const file = path.join(files, path.basename(q.url));
  if (!fs.existsSync(file)) { r.statusCode = 404; r.end(); return; }
  const data = fs.readFileSync(file);
  if (damage && file.includes('wharfkey-')) data[data.length - 100] ^= 1;
  r.end(data);
}).listen(8125, '0.0.0.0');

// Not spawnSync: the files come from this very program.
const run = (cmd, args, env = {}) => new Promise((ok) => {
  const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  const timer = setTimeout(() => { text += '\n(took too long)'; p.kill(); }, 90000);
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
  p.on('close', (code) => { clearTimeout(timer); ok({ code, text }); });
  // What goes on in the background must not hold on to the output, or a remote session never ends.
  p.on('exit', (code) => setTimeout(() => ok({ code: -2, text: `${text}\n(ended with ${code}, but something keeps its output open)` }), 8000).unref());
  p.on('error', (e) => ok({ code: -1, text: e.message }));
});
const portal = async (method, url, body) => {
  const r = await fetch(`http://localhost:9404${url}`, { method, headers: { 'X-Portal': '1', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const data = await r.json();
  assert.ok(r.ok, `${method} ${url}: ${JSON.stringify(data)}`);
  return data;
};
const invite = async () => (await portal('POST', '/api/machines/invite')).code;
const FROM = 'http://127.0.0.1:8125';
// The same commands as on the page, only with another place to download from.
const install = (code, from = FROM) => {
  if (process.platform === 'win32') return run('powershell.exe', ['-NoProfile', '-Command', `& ([scriptblock]::Create((irm ${from}/install-agent.ps1))) ${code}`], { WHARFKEY_SOURCE: from });
  if (process.platform === 'darwin') return run('sh', ['-c', `curl -fsSL ${from}/install-agent.sh | sh -s -- ${code}`], { WHARFKEY_SOURCE: from });
  return run('sh', ['-c', `curl -fsSL ${from}/install-agent.sh | sudo WHARFKEY_SOURCE=${from} sh -s -- ${code}`]);
};
const installed = { win32: path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Wharfkey', 'wharfkey.exe'), darwin: path.join(os.homedir(), '.local/bin/wharfkey'), linux: '/usr/local/bin/wharfkey' }[process.platform];
const there = (...args) => (process.platform === 'linux' ? run('sudo', [installed, ...args]) : run(installed, args));

let failed = false;
try {
  let r = await run(portalProgram, ['--port', '9404', '--home', path.join(temp, 'data'), '--no-open']);
  assert.equal(r.code, 0, r.text);
  await portal('POST', '/api/setup', { passwords: 'click' });

  r = await install('nonsense');
  assert.ok(r.code !== 0 && /code is missing/.test(r.text), r.text);
  assert.ok(!fs.existsSync(installed), 'nothing is installed without a code');
  damage = true;
  r = await install(await invite());
  damage = false;
  assert.ok(r.code !== 0 && /damaged/.test(r.text), r.text);
  assert.ok(!fs.existsSync(installed), 'a damaged file is not installed');
  say('without a good code or a good download, nothing is installed');

  r = await install(await invite());
  console.log(r.text.trim().split('\n').map((l) => `     | ${l}`).join('\n'));
  assert.equal(r.code, 0);
  assert.match(r.text, /Done\. This machine now shows up in the Wharfkey on /);
  const added = (await portal('GET', '/api/machines/invite')).added;
  assert.equal(added.type, 'agent');
  if (process.platform === 'linux') assert.equal(added.ok, true, JSON.stringify(added));
  say(`one command installed it, and it shows up as ${added.name}, at ${added.host}`);

  const status = await there('agent', 'status');
  assert.match(status.text, /may use it, since/, status.text);
  if (process.platform === 'linux') assert.equal(spawnSync('systemctl', ['is-enabled', 'wharfkey-agent'], { encoding: 'utf8' }).stdout.trim(), 'enabled');
  else if (process.platform === 'darwin') assert.match(spawnSync('launchctl', ['list'], { encoding: 'utf8' }).stdout, /cloud\.jahmed\.wharfkey-agent/);
  else assert.ok(fs.existsSync(path.join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs/Startup/Wharfkey agent.lnk')));
  if (process.platform === 'win32') {
    const known = spawnSync('reg.exe', ['query', 'HKCU\\Environment', '/v', 'Path'], { encoding: 'utf8' }).stdout;
    assert.equal(known.split(';').filter((p) => p.trim().endsWith('Programs\\Wharfkey')).length, 1, known);
    assert.deepEqual(fs.readdirSync(path.dirname(installed)), ['wharfkey.exe'], 'nothing else is left there');
  }
  if (process.platform === 'win32') assert.match(spawnSync('netsh.exe', ['advfirewall', 'firewall', 'show', 'rule', 'name=Wharfkey agent'], { encoding: 'utf8' }).stdout, /9010/);
  say('it starts by itself from now on');

  const before = (await portal('GET', '/api/state')).servers.length;
  r = await install(await invite());
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /Done\./, r.text);
  assert.equal((await portal('GET', '/api/state')).servers.length, before);
  assert.match((await there('agent', 'status')).text, /is running/);
  say('running it again updates it, and does not add the machine twice');

  if (process.platform === 'linux' && process.arch === 'x64') {
    // A machine of its own: another name, another address, no systemd, and nothing but curl.
    const box = ['run', '-d', '--rm', '--name', 'wharfkey-test-machine', '--hostname', 'other-box', '-v', '/var/run/docker.sock:/var/run/docker.sock', 'buildpack-deps:noble-curl', 'sleep', '600'];
    assert.equal((await run('docker', box)).code, 0);
    const own = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('172.')).address;
    const from = `http://${own}:8125`;
    r = await run('docker', ['exec', '-e', `WHARFKEY_SOURCE=${from}`, 'wharfkey-test-machine', 'sh', '-c', `curl -fsSL ${from}/install-agent.sh | sh -s -- ${await invite()}`]);
    console.log(r.text.trim().split('\n').map((l) => `     | ${l}`).join('\n'));
    assert.match(r.text, /Done\./);
    const other = (await portal('GET', '/api/machines/invite')).added;
    assert.equal(other.name, 'other-box');
    assert.equal(other.ok, true);
    assert.notEqual(other.host, own);
    assert.ok((await portal('GET', `/api/images?conn=${other.conn}`)).images.length);
    say(`another machine, ${other.name} at ${other.host}, joined with the same kind of command`);
    await run('docker', ['kill', 'wharfkey-test-machine']);
    let gone;
    for (let i = 0; i < 90 && !gone; i++) {
      await sleep(500);
      gone = (await portal('GET', '/api/state')).servers.find((s) => s.conn === other.conn && !s.ok);
    }
    assert.ok(gone, 'the page says that it is not reachable any more');
    assert.match(gone.status.reason, /other|172\.|answer|refused/);
    say(`when it is switched off, the page says: ${gone.status.reason}`);
  }
} catch (e) {
  failed = true;
  console.log(`FAIL ${e.stack}`);
} finally {
  if (fs.existsSync(installed)) {
    await there('agent', 'startup', 'off');
    await there('agent', 'stop');
  }
  await run(portalProgram, ['stop', '--port', '9404']);
  web.close();
}
process.exit(failed ? 1 : 0);
