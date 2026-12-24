// Manages a real Docker or Podman through an agent, with two copies of Wharfkey that know nothing of
// each other: one is the agent, the other the portal. Makes only things called wharfkey-test-…, and
// removes them again.
//   node test/agent.mjs target/debug/wharfkey [--listen 127.0.0.1]
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

const program = path.resolve(process.argv[2]);
const listen = process.argv.slice(3);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wharfkey-agent-'));
const [agentHome, portalHome, otherHome, secondHome, thirdHome] = ['agent', 'portal', 'other', 'second', 'third'].map((n) => path.join(temp, n));
const [SECOND, THIRD] = [19011, 19012];
const [AGENT, PORTAL, OTHER, WEB, WEB2] = [19010, 19000, 19001, 19080, 19081];
const IMAGE = process.env.WHARFKEY_TEST_IMAGE || 'docker.io/library/nginx:alpine'; // something with nginx
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const say = (what) => console.log(`ok   ${what}`);

let inviteListen = listen[1] || '0.0.0.0';
function wharfkey(...args) {
  const r = spawnSync(program, args, { encoding: 'utf8', timeout: 60000, env: { ...process.env, WHARFKEY_HOME: path.join(temp, 'none'), WHARFKEY_INVITE_LISTEN: inviteListen } });
  return { code: r.status, text: `${r.stdout}${r.stderr}` };
}
const agent = (...args) => wharfkey('agent', ...args, '--home', agentHome);
const start = () => agent('--port', String(AGENT), ...listen);
const codeOf = (text) => text.match(/wk1-\S+/)[0];

async function ask(port, method, url, body, wrong = false) {
  const r = await fetch(`http://localhost:${port}${url}`, { method, headers: { 'X-Portal': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  const data = await r.json();
  assert.equal(r.ok, !wrong, `${method} ${url}: ${JSON.stringify(data).slice(0, 400)}`);
  return data;
}
const portal = (method, url, body, wrong) => ask(PORTAL, method, url, body, wrong);
async function until(what, test, ms = 60000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await test();
    if (last) return last;
    await sleep(300);
  }
  throw new Error(`never happened: ${what}`);
}
async function job(started, title) {
  const done = await until(title, async () => {
    const j = await portal('GET', `/api/jobs?id=${started.job}&from=0`);
    return j.status !== 'running' && j;
  }, 180000);
  assert.equal(done.status, 'done', `${title}: ${done.lines.slice(-8).join('\n')}`);
  return done.lines;
}

let conn;
const item = (name) => portal('GET', '/api/state').then((s) => s.items.find((i) => i.conn === conn && i.name.includes(name)));
const server = () => portal('GET', '/api/state').then((s) => s.servers.find((x) => x.conn === conn));
let failed = null;
try {
  // -- Joining
  let out = start();
  assert.equal(out.code, 0, out.text);
  assert.match(out.text, /It found (Docker|Podman) \d/, out.text);
  assert.match(agent('status').text, /Nobody has joined it yet/);
  const code = codeOf(out.text);
  say('the agent starts, finds the engine and shows a code');
  assert.match(start().text, /already running/);

  for (const [port, home] of [[PORTAL, portalHome], [OTHER, otherHome]]) {
    if (port === OTHER) inviteListen = 'off';
    const r = wharfkey('--port', String(port), '--home', home, '--no-open');
    assert.equal(r.code, 0, r.text);
    await ask(port, 'POST', '/api/setup', { passwords: 'click' });
  }
  assert.match((await portal('POST', '/api/servers', { type: 'agent', code: `${code.slice(0, -3)}AAA` }, true)).error, /not a complete join code/);
  const joined = await portal('POST', '/api/servers', { type: 'agent', code: `${code.slice(0, 50)}\n${code.slice(50)}`, name: 'nas' });
  assert.equal(joined.ok, true, JSON.stringify(joined));
  conn = joined.conn;
  say(`the portal joins with the code, at ${joined.host}`);
  assert.match((await ask(OTHER, 'POST', '/api/servers', { type: 'agent', code }, true)).error, /already used/);
  say('the same code does not let anyone else in');
  if (process.platform !== 'win32') {
    for (const f of [path.join(agentHome, 'agent.json'), path.join(portalHome, 'portal-key.json')]) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);
    say('only the owner can read the keys');
  }

  // -- Everything a portal does with an engine
  await job(await portal('POST', '/api/containers/run', { conn, image: IMAGE, name: 'wharfkey-test-web', ports: `${WEB}:80`, volumes: 'wharfkey-test-data:/data', env: 'ADMIN_PASSWORD=test-only', restart: 'no', network: false }), 'run a container');
  const web = await until('the container shows up', () => item('wharfkey-test-web').then((i) => i && i.state === 'running' && i));
  assert.equal(web.place, joined.name);
  assert.equal(await until('it answers', () => fetch(`http://127.0.0.1:${WEB}/`).then((r) => r.status, () => 0)), 200);
  say('a container runs there, and is shown under the name of the machine');
  const box = { conn, id: web.id, name: web.name };
  assert.match((await portal('POST', '/api/containers/exec', { ...box, command: 'echo hello from there' })).output, /hello from there/);
  await until('its log', () => portal('GET', `/api/logs?${new URLSearchParams({ tail: '100', ...box })}`).then((l) => l.text.includes('GET / HTTP')));
  await until('its load', () => portal('GET', '/api/stats').then((s) => Object.keys(s).some((k) => k.startsWith(conn))));
  assert.ok(JSON.stringify(await portal('GET', `/api/containers/inspect?conn=${conn}&id=${web.id}`)).includes('wharfkey-test-web'));
  say('commands, logs, load and settings');
  for (const [action, state] of [['stop', 'exited'], ['start', 'running'], ['restart', 'running']]) {
    await portal('POST', '/api/action', { ...box, scope: 'item', action });
    await until(action, () => item('wharfkey-test-web').then((i) => i && (i.state === state || (state === 'exited' && i.state === 'stopped'))));
  }
  say('stop, start and restart');
  assert.ok((await portal('GET', `/api/images?conn=${conn}`)).images.some((i) => i.tags.some((t) => t.includes(IMAGE.split('/').pop()))));
  await job(await portal('POST', '/api/images/store', { conn, ref: IMAGE }), 'store an image');
  const file = (await portal('GET', '/api/archives')).files[0];
  assert.ok(file.size > 10e6, `${file.size} bytes`);
  await job(await portal('POST', '/api/archives/load', { conn, name: file.name }), 'load an image');
  say(`an image of ${Math.round(file.size / 1e6)} MB goes both ways`);
  assert.ok((await portal('GET', `/api/volumes?conn=${conn}`)).volumes.some((v) => v.name === 'wharfkey-test-data' && v.usedBy.length));
  await portal('POST', '/api/networks/create', { conn, name: 'wharfkey-test-net' });
  await portal('POST', '/api/networks/remove', { conn, name: 'wharfkey-test-net' });
  say('volumes and networks');

  // -- Compose runs on the other machine
  const yaml = `services:\n  page:\n    image: ${IMAGE}\n    ports: ["127.0.0.1:${WEB2}:80"]\n    environment:\n      WORD: \${WORD}\n`;
  await portal('POST', '/api/stacks/save', { name: 'wharfkey-test-stack', conn, yaml, env: 'WORD=from-the-portal', isNew: true });
  const lines = await job(await portal('POST', '/api/stacks/act', { name: 'wharfkey-test-stack', conn, action: 'up' }), 'compose up');
  assert.ok(lines.some((l) => l.includes('compose up')), lines.join('\n'));
  const page = await until('the project runs', () => item('wharfkey-test-stack').then((i) => i && i.state === 'running' && i));
  assert.match((await portal('POST', '/api/containers/exec', { conn, id: page.id, command: 'printenv WORD' })).output, /from-the-portal/);
  await job(await portal('POST', '/api/stacks/act', { name: 'wharfkey-test-stack', conn, action: 'down' }), 'compose down');
  await until('the project is gone', () => item('wharfkey-test-stack').then((i) => !i));
  say('a compose project, with its .env file, starts there and is removed');

  // -- Trying to get in without a key
  const at = joined.host;
  const plain = await new Promise((ok) => {
    const s = net.connect(AGENT, at, () => s.write('GET /containers/json HTTP/1.1\r\nHost: x\r\n\r\n'));
    let got = '';
    s.on('data', (d) => { got += d.toString('latin1'); }).on('close', () => ok(got)).on('error', () => {});
  });
  assert.ok(!plain.includes('HTTP') && !plain.includes('nginx'), plain);
  const secure = await new Promise((ok) => {
    const s = tls.connect({ host: at, port: AGENT, rejectUnauthorized: false, ALPNProtocols: ['wharfkey-agent/1'] }, () => s.write('{"do":"engine","engine":"docker"}\n'));
    let got = '';
    s.on('data', (d) => { got += d; }).on('error', (e) => { got += `refused: ${e.code || e.message}`; }).on('close', () => ok(got));
  });
  assert.ok(!secure.includes('"ok"'), secure);
  say('plain and TLS connections without a key get nothing');
  const idle = Array.from({ length: 400 }, () => net.connect(AGENT, at).on('error', () => {}));
  await sleep(300);
  assert.match(agent('status').text, /is running/, 'its owner is still heard');
  idle.forEach((s) => s.destroy());
  await until('the portal is heard again', () => portal('GET', `/api/images?conn=${conn}`).then(() => true, () => false), 20000);
  say('400 silent connections do not stop it for long');

  // -- One command: the machine reports itself
  const joinAs = (home, port, invitation) => wharfkey('agent', 'join', invitation, '--home', home, '--port', String(port), ...listen);
  const invitation = await portal('POST', '/api/machines/invite');
  assert.ok(invitation.open && invitation.listening && invitation.code.startsWith('wkp1-'), JSON.stringify(invitation));
  out = joinAs(secondHome, SECOND, invitation.code);
  assert.equal(out.code, 0, out.text);
  assert.match(out.text, /Done\. This machine now shows up in the Wharfkey on /);
  const used = await portal('GET', '/api/machines/invite');
  assert.ok(!used.open && used.added.ok, JSON.stringify(used));
  assert.equal((await portal('GET', '/api/state')).servers.length, 2);
  say('with one command, a machine sets itself up and shows up by itself');
  out = joinAs(thirdHome, THIRD, invitation.code);
  assert.match(out.text, /already used|could not report/, out.text);
  assert.equal((await portal('GET', '/api/state')).servers.length, 2);
  say('the same command does not add another machine');
  // The other portal cannot be reached from outside, like a PC behind a firewall.
  const quietly = await ask(OTHER, 'POST', '/api/machines/invite');
  assert.equal(quietly.listening, false);
  assert.match((await ask(OTHER, 'POST', '/api/machines/claim', { address: `${at}:${AGENT}` }, true)).error, /not set up with this command/);
  out = wharfkey('agent', 'join', quietly.code, '--home', secondHome);
  assert.match(out.text, /enter this address there/, out.text);
  assert.match((await ask(OTHER, 'POST', '/api/machines/claim', { address: `${at}:19099` }, true)).error, /refused the connection|did not answer/);
  const claimed = await ask(OTHER, 'POST', '/api/machines/claim', { address: `${at}:${SECOND}` });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.ok((await ask(OTHER, 'GET', `/api/images?conn=${claimed.conn}`)).images.length);
  say('a portal that cannot be reached finds the machine by its address');
  await ask(OTHER, 'POST', '/api/machines/invite');
  await ask(OTHER, 'DELETE', '/api/machines/invite');
  assert.equal((await ask(OTHER, 'GET', '/api/machines/invite')).open, false);
  await portal('DELETE', '/api/servers', { conn: used.added.conn });

  // -- Restarts, and letting go
  assert.match(agent('status').text, /may use it, since 20/);
  assert.match(agent('stop').text, /The agent stopped/);
  assert.match(agent('status').text, /not running/);
  await until('the portal notices', () => server().then((s) => !s.ok && /refused the connection|did not answer/.test(s.status.reason)), 40000);
  assert.equal(start().code, 0);
  await until('the portal finds it again', () => server().then((s) => s.ok), 60000);
  say('after a restart of the agent, the portal is back without joining again');
  await portal('POST', '/api/containers/remove', { conn, id: (await until('the container', () => item('wharfkey-test-web'))).id });
  await portal('POST', '/api/volumes/remove', { conn, name: 'wharfkey-test-data' });
  assert.equal(agent('forget', 'nobody').code, 1);
  const name = agent('status').text.match(/^ {2}(.+) may use it/m)[1];
  assert.match(agent('forget', name).text, /may no longer use/);
  assert.match((await portal('GET', `/api/images?conn=${conn}`, null, true)).error, /no longer allowed/);
  say('a forgotten portal is refused at once');
  const again = await portal('POST', '/api/servers', { type: 'agent', code: codeOf(agent().text), name: 'nas' });
  assert.equal(again.conn, conn, 'the same machine keeps its place');
  await portal('DELETE', '/api/servers', { conn });
  await until('the agent forgets a portal that removed it', async () => /Nobody has joined/.test(agent('status').text), 20000);
  say('removing the machine in the portal takes away its access too');
} catch (e) {
  failed = e;
  console.log(`FAIL ${e.stack}`);
  for (const f of [path.join(agentHome, 'agent.log'), path.join(portalHome, 'wharfkey.log')]) if (fs.existsSync(f)) console.log(`--- ${path.basename(f)}\n${fs.readFileSync(f, 'utf8').slice(-1500)}`);
} finally {
  agent('stop');
  for (const home of [secondHome, thirdHome]) wharfkey('agent', 'stop', '--home', home);
  wharfkey('stop', '--port', String(PORTAL));
  wharfkey('stop', '--port', String(OTHER));
  const engine = process.env.WHARFKEY_TEST_ENGINE || 'docker';
  const quiet = (...args) => { try { return execFileSync(engine, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
  const left = quiet('ps', '-aq', '--filter', 'name=wharfkey-test-').split(/\s+/).filter(Boolean);
  if (left.length) quiet('rm', '-f', ...left);
  quiet('volume', 'rm', 'wharfkey-test-data');
  try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { console.log(`could not delete ${temp}: ${e.code}`); }
  if (!failed) console.log(left.length ? `it left ${left.length} containers behind` : 'nothing is left behind');
}
process.exit(failed ? 1 : 0);
