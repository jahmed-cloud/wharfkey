// Starts and stops a project like the ones people really have, with a real Podman or Docker:
// - a setup job that has finished, which makes "podman pod stop" say OK and stop nothing,
// - programs that do not listen when they are asked to stop, so stopping takes ten seconds,
// - a program that gives up right after it was started.
// Makes only things called wharfkey-test-…, and removes them again.
//   node test/stop.mjs target/debug/wharfkey podman
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const program = path.resolve(process.argv[2]);
const engine = process.argv[3];
const IMAGE = process.env.WHARFKEY_TEST_IMAGE || 'docker.io/library/nginx:alpine';
const PORT = engine === 'podman' ? 19600 : 19601;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wharfkey-stop-'));
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const say = (what) => console.log(`ok   ${engine}: ${what}`);
const cli = (...args) => {
  const r = spawnSync(engine, args, { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}`.trim(), err: `${r.stderr}`.trim() };
};
const names = ['db', 'web', 'worker', 'migrate', 'crash'].map((n) => `wharfkey-test-${n}`);
const clean = () => {
  if (engine === 'podman') cli('pod', 'rm', '-f', '-t', '0', 'wharfkey-test-pod');
  cli('rm', '-f', ...names);
};
// What the engine itself says, not what Wharfkey says.
const really = () => Object.fromEntries(cli('ps', '-a', '--filter', 'name=wharfkey-test-', '--format', '{{.Names}} {{.State}}').out.split('\n').filter(Boolean).map((l) => l.replace('wharfkey-test-', '').split(' ')));
const api = async (method, url, body, wrong) => {
  const r = await fetch(`http://localhost:${PORT}${url}`, { method, headers: { 'X-Portal': '1', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const d = await r.json();
  assert.equal(r.ok, !wrong, `${method} ${url}: ${JSON.stringify(d).slice(0, 300)}`);
  return d;
};
const shown = async (project) => (await api('GET', '/api/state')).items.filter((i) => i.conn === engine && i.groupLabel === project);
const states = (items) => Object.fromEntries(items.map((i) => [i.service, i.state]));
const act = async (body, wrong) => {
  const begin = Date.now();
  const answer = await api('POST', '/api/action', { conn: engine, ...body }, wrong);
  return { ...answer, seconds: (Date.now() - begin) / 1000 };
};

let failed = false;
clean();
try {
  const pod = engine === 'podman' ? ['--pod', 'wharfkey-test-pod'] : [];
  if (pod.length) assert.equal(cli('pod', 'create', '--name', 'wharfkey-test-pod', '--infra=false', '--share=').code, 0);
  const make = (project, name, restart, command, extra = []) => {
    const r = cli('run', '-d', ...(project === 'wharfkey-test-shop' ? pod : []), '--name', `wharfkey-test-${name}`, '--restart', restart, '--label', `com.docker.compose.project=${project}`, '--label', `com.docker.compose.service=${name}`, ...extra, IMAGE, ...command);
    assert.equal(r.code, 0, r.err);
  };
  const deaf = ['sh', '-c', "trap '' TERM; while true; do sleep 1; done"];
  make('wharfkey-test-shop', 'db', 'unless-stopped', ['sh', '-c', "trap 'exit 0' INT TERM; while true; do sleep 0.2; done"], ['--stop-signal', 'SIGINT']);
  make('wharfkey-test-shop', 'web', 'unless-stopped', deaf, ['--label', 'com.docker.compose.depends_on=db:service_started:false']);
  make('wharfkey-test-shop', 'worker', 'unless-stopped', deaf, ['--label', 'com.docker.compose.depends_on=db:service_started:false']);
  make('wharfkey-test-shop', 'migrate', 'no', ['true']);
  make('wharfkey-test-crash', 'crash', 'no', ['sh', '-c', 'echo no settings; exit 3']);
  // A busy machine needs a moment longer to run even a short program.
  const ready = { db: 'running', web: 'running', worker: 'running', migrate: 'exited', crash: 'exited' };
  for (let i = 0; i < 40 && !(really().migrate === 'exited' && really().crash === 'exited'); i++) await sleep(500);
  assert.deepEqual(really(), ready);

  const r = spawnSync(program, ['--port', String(PORT), '--home', home, '--no-open'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  await api('POST', '/api/setup', { passwords: 'never' });
  const { group } = (await shown('wharfkey-test-shop'))[0];
  const shop = { scope: 'group', group };

  // While it stops, the list keeps coming, and says so.
  let done = false;
  const seen = new Set();
  const stopping = act({ ...shop, action: 'stop' }).then((a) => { done = true; return a; });
  while (!done) {
    seen.add(Object.values(states(await shown('wharfkey-test-shop'))).filter((s) => s === 'running' || s === 'stopping').length);
    await sleep(400);
  }
  const stopped = await stopping;
  const after = really();
  for (const s of ['db', 'web', 'worker']) assert.equal(after[s], 'exited', `${s}: ${JSON.stringify(after)}`);
  assert.ok(stopped.seconds < 18, `side by side, not one after the other: ${stopped.seconds} s`);
  for (const s of Object.values(states(await shown('wharfkey-test-shop')))) assert.equal(s, 'exited', 'the page says the same at once');
  say(`a project with a finished job and two deaf programs really stops, in ${stopped.seconds.toFixed(0)} s; the page saw ${[...seen].join(', ')} running`);

  await act({ ...shop, action: 'start' });
  await sleep(500);
  let now = really();
  for (const s of ['db', 'web', 'worker']) assert.equal(now[s], 'running', JSON.stringify(now));
  say('and it really starts again');
  await act({ ...shop, action: 'restart' });
  now = really();
  for (const s of ['db', 'web', 'worker']) assert.equal(now[s], 'running', JSON.stringify(now));
  say('and restarts');

  const one = (await shown('wharfkey-test-shop')).find((i) => i.service === 'db');
  const item = { scope: 'item', id: one.id, name: one.name };
  await act({ ...item, action: 'stop' });
  assert.equal(really().db, 'exited');
  await act({ ...item, action: 'start' });
  assert.equal(really().db, 'running');
  say('one container of it stops and starts');

  const crash = await act({ scope: 'group', group: (await shown('wharfkey-test-crash'))[0].group, action: 'start' }, true);
  assert.match(crash.error, /crash started, but stopped again right away with error 3/);
  say('a program that gives up at once is reported, instead of "Started"');
} catch (e) {
  failed = true;
  console.log(`FAIL ${engine}: ${e.stack}\n${JSON.stringify(really())}`);
} finally {
  spawnSync(program, ['stop', '--port', String(PORT)]);
  clean();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  const left = cli('ps', '-aq', '--filter', 'name=wharfkey-test-').out;
  console.log(left ? `left behind: ${left}` : `     ${engine}: nothing is left behind`);
}
process.exit(failed ? 1 : 0);
