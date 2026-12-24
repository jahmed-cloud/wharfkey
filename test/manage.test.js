'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createClient, friendly, sshArgs } = require('../lib/client');
const { containerSpec, createManager, splitTag, words } = require('../lib/manage');
const { cleanServer } = require('../lib/connections');
const { createCompose, follow } = require('../lib/compose');
const { createArchives } = require('../lib/archives');
const { createJobs } = require('../lib/jobs');
const { createAuth } = require('../lib/auth');
const { createStore } = require('../lib/store');

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wharfkey-'));
async function engine(answer) {
  const seen = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    seen.push({ call: `${req.method} ${decodeURIComponent(req.url)}`, body });
    const a = answer(`${req.method} ${req.url.split('?')[0]}`, body) || { status: 404, body: { message: 'no such thing' } };
    res.statusCode = a.status || 200;
    res.end(typeof a.body === 'string' || Buffer.isBuffer(a.body) ? a.body : JSON.stringify(a.body ?? a));
  });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  const { port } = srv.address();
  const client = createClient({ host: '127.0.0.1', port });
  return { port, client, seen, manage: createManager({ client }), close: () => { client.close(); srv.closeAllConnections(); srv.close(); } };
}
const quiet = () => { const lines = []; return { lines, log: (l) => lines.push(l), progress: () => {}, signal: new AbortController().signal }; };

test('the run form becomes what the engine expects', () => {
  const { name, body } = containerSpec({
    image: 'postgres:17', name: 'db', ports: '5433:5432\n53/udp', env: 'POSTGRES_PASSWORD=a=b c\n# note\n', restart: 'always',
    volumes: 'data:/var/lib/data\nC:\\My files\\x:/in:ro\n/srv:/srv', command: 'postgres -c "shared buffers=1"', networkName: 'shop',
  }, { windowsPaths: true });
  assert.equal(name, 'db');
  assert.deepEqual(body.Cmd, ['postgres', '-c', 'shared buffers=1']);
  assert.deepEqual(body.Env, ['POSTGRES_PASSWORD=a=b c']);
  assert.deepEqual(body.HostConfig, {
    PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '5433' }], '53/udp': [{ HostIp: '127.0.0.1', HostPort: '53' }] },
    Binds: ['data:/var/lib/data', '/mnt/c/My files/x:/in:ro', '/srv:/srv'], RestartPolicy: { Name: 'always' }, NetworkMode: 'shop',
  });
  assert.equal(containerSpec({ image: 'x', ports: '80', network: true }).body.HostConfig.PortBindings['80/tcp'][0].HostIp, '');
  for (const wrong of [{ image: '' }, { image: 'x; rm' }, { image: 'x', name: '-x' }, { image: 'x', ports: '70000:80' }, { image: 'x', env: 'no value' }, { image: 'x', volumes: 'data' }]) assert.throws(() => containerSpec(wrong), { status: 400 }, JSON.stringify(wrong));
});

test('image names are split at the tag, not at a registry port', () => {
  assert.deepEqual(splitTag('nginx'), ['nginx', 'latest']);
  assert.deepEqual(splitTag('reg.lan:5000/a/b'), ['reg.lan:5000/a/b', 'latest']);
  assert.deepEqual(splitTag('reg.lan:5000/a/b:2'), ['reg.lan:5000/a/b', '2']);
  assert.deepEqual(splitTag('a@sha256:ab'), ['a@sha256:ab', '']);
  assert.deepEqual(words(`a 'b c' "d \\"e"`), ['a', 'b c', 'd "e']);
});

test('pull shows progress, and an error inside a "200 OK" answer counts as an error', async () => {
  let lines = [{ status: 'Pulling', id: 'l1' }, { status: 'Downloading', id: 'l1', progressDetail: { current: 5, total: 10 } }, { status: 'Status: Downloaded' }];
  const e = await engine(() => ({ body: lines.map((l) => JSON.stringify(l)).join('\r\n') }));
  const job = quiet();
  let progress = 0;
  job.progress = (p) => { progress = p; };
  await e.manage.pull('redis:7', job);
  assert.equal(e.seen[0].call, 'POST /images/create?fromImage=redis&tag=7');
  assert.equal(progress, 0.5);
  assert.deepEqual(job.lines, ['Pulling redis:7', 'l1: Pulling', 'Status: Downloaded', 'Done.']);
  lines = [{ error: 'lookup index.docker.io: Temporary failure in name resolution' }];
  await assert.rejects(e.manage.pull('redis', quiet()), /cannot reach the internet/);
  e.close();
});

test('run pulls a missing image, and removes a container that cannot start', async () => {
  const e = await engine((call) => ({
    'POST /images/create': { body: '{"status":"ok"}' }, 'POST /containers/create': { Id: 'c'.repeat(64) },
    [`POST /containers/${'c'.repeat(64)}/start`]: { status: 500, body: { message: 'port is already allocated' } }, [`DELETE /containers/${'c'.repeat(64)}`]: { body: '' },
  }[call]));
  await assert.rejects(e.manage.run({ image: 'nginx', name: 'web', ports: '80:80' }, quiet()), /port is already allocated/);
  assert.deepEqual(e.seen.map((s) => s.call.replace(/c{64}/, 'ID')), ['GET /images/nginx/json', 'POST /images/create?fromImage=nginx&tag=latest', 'POST /containers/create?name=web', 'POST /containers/ID/start', 'DELETE /containers/ID?force=1']);
  e.close();
});

test('a command ends even when the engine keeps the connection open, as Podman does', async () => {
  let asked = 0;
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('/exec')) return res.end('{"Id":"e1"}');
    if (req.url.endsWith('/start')) return res.write(Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0, 0, 3]), Buffer.from('hi\n')])); // never ended
    asked += 1;
    return res.end(JSON.stringify({ Running: asked < 3, ExitCode: 3 }));
  });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  const client = createClient({ host: '127.0.0.1', port: srv.address().port });
  assert.deepEqual(await createManager({ client }).exec('c1', 'echo hi; exit 3'), { output: 'hi\n', exitCode: 3 });
  asked = -1e9;
  assert.match((await createManager({ client, execLimit: 300 }).exec('c1', 'sleep 99')).output, /^hi\n\n\(still running/);
  client.close();
  srv.closeAllConnections();
  srv.close();
});

test('an image is stored as a file and loaded back unchanged', async () => {
  const dir = temp();
  const tar = Buffer.alloc(300000, 7);
  const e = await engine((call) => (call.startsWith('GET') ? { body: tar } : { body: '{"stream":"Loaded image: x"}' }));
  const archives = createArchives({ dir });
  const file = await archives.pathFor('docker.io/library/redis:7');
  await e.manage.save('docker.io/library/redis:7', file, quiet());
  assert.deepEqual((await archives.list()).map((f) => [f.name, f.size]), [['docker.io_library_redis_7.tar', 300000]]);
  await e.manage.load(archives.find('docker.io_library_redis_7.tar'), quiet());
  assert.ok(e.seen[1].body.equals(tar));
  for (const name of ['../vault.json', 'a/b.tar', 'x.exe', '..tar', undefined]) assert.throws(() => archives.find(name), { status: 400 });
  e.close();
  fs.rmSync(dir, { recursive: true });
});

test('the API also works through a program, the way SSH connections do', async () => {
  const e = await engine((call) => (call === 'GET /version' ? { Version: '27' } : { body: Buffer.alloc(200000, 65) }));
  const pipe = `const s=require("net").connect(${e.port},"127.0.0.1");process.stdin.pipe(s);s.pipe(process.stdout)`;
  const client = createClient({ cmd: process.execPath, args: ['-e', pipe] });
  assert.equal((await client.json('GET', '/version')).Version, '27');
  assert.equal((await client.raw('GET', '/big')).length, 200000);
  client.close();
  const refused = createClient({ cmd: process.execPath, args: ['-e', 'console.error("user@box: Permission denied (publickey).");process.exit(255)'] });
  await assert.rejects(refused.json('GET', '/version'), /refused the SSH key/);
  const missing = createClient({ cmd: 'no-such-program', args: [] });
  await assert.rejects(missing.json('GET', '/version'), /not installed/);
  e.close();
});

test('server details are checked, and cannot smuggle in ssh options', () => {
  assert.deepEqual(cleanServer({ host: ' 192.168.1.20 ', user: 'root', port: '' }), { name: '192.168.1.20', type: 'ssh', host: '192.168.1.20', port: 0, user: 'root', keyFile: '', certDir: '' });
  for (const wrong of [{ host: '-oProxyCommand=calc' }, { host: 'a b' }, { host: '' }, { host: 'x', user: '-l' }, { host: 'x', user: 'a;b' }, { host: 'x', port: 70000 }, { host: 'x', keyFile: 'C:\\nope' }, { host: 'x', type: 'tls', certDir: temp() }]) assert.throws(() => cleanServer(wrong), { status: 400 }, JSON.stringify(wrong));
  const args = sshArgs({ host: 'box', user: 'me', port: 2222 });
  assert.deepEqual(args.slice(-2), ['--', 'me@box']);
  assert.ok(args.includes('BatchMode=yes'));
  assert.match(friendly(new Error('Host key verification failed.'), {}), /confirm the server/);
});

test('compose: write, start, read and delete a project', async () => {
  const dir = temp();
  const ran = [];
  const kinds = { podman: { kind: 'podman', name: 'Podman' }, 'srv-1': { kind: 'server', name: 'Box', server: { type: 'ssh', host: 'box', name: 'Box' } }, 'srv-2': { kind: 'server', name: 'T', server: { type: 'tcp', host: 'box' } } };
  const compose = createCompose({ dir, connections: { get: (c) => kinds[c] }, run: async (cmd, args, o) => { ran.push([cmd, args, o]); } });
  const yaml = 'services:\r\n  web:\r\n    image: nginx\r\n';
  await compose.save({ name: 'shop', conn: 'podman', yaml, env: 'A=1', isNew: true });
  await assert.rejects(compose.save({ name: 'shop', conn: 'podman', yaml, isNew: true }), /already a project/);
  await assert.rejects(compose.save({ name: '../x', conn: 'podman', yaml }), /small letters/);
  await assert.rejects(compose.save({ name: 'x', conn: 'podman', yaml: 'hello' }), /services/);
  const [shop] = await compose.list([]);
  assert.deepEqual(await compose.read(shop), { yaml: yaml.replace(/\r/g, ''), env: 'A=1' });
  await compose.save({ name: 'shop', conn: 'podman', yaml, env: null });
  assert.equal((await compose.read(shop)).env, 'A=1', 'null keeps the .env file');
  await compose.act(shop, 'update', quiet());
  assert.deepEqual(ran.map(([c, a]) => [c, ...a.slice(-3)].join(' ')), ['podman -p shop pull', 'podman up -d --force-recreate']);
  ran.length = 0;
  await compose.act({ ...shop, conn: 'srv-1' }, 'up', quiet());
  assert.deepEqual(ran.map(([c]) => c), ['ssh', 'ssh', 'ssh']);
  assert.match(ran[0][1].at(-1), /cat > "\$HOME\/.wharfkey\/stacks\/shop"\/compose\.yaml$/);
  assert.match(ran[0][2].input, /^services:/);
  assert.match(ran[2][1].at(-1), /docker compose -p shop up -d/);
  ran.length = 0;
  await compose.act({ ...shop, conn: 'srv-2' }, 'down', quiet());
  assert.deepEqual([ran[0][0], ran[0][2].env.DOCKER_HOST], ['docker', 'tcp://box:2375']);
  fs.writeFileSync(path.join(dir, 'shop', 'mine.txt'), 'keep');
  await compose.forget('shop');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'shop')), ['mine.txt'], 'only its own files are deleted');
  fs.rmSync(dir, { recursive: true });
});

test('projects started elsewhere are listed, and only opened when their file is really here', async () => {
  const dir = temp();
  fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services: {}');
  const compose = createCompose({ dir: path.join(dir, 'stacks'), connections: { get: () => ({ kind: 'podman' }) } });
  const item = (groupLabel, configFiles, conn = 'podman') => ({ groupKind: 'compose', groupLabel, conn, configFiles, workingDir: dir });
  const list = await compose.list([item('here', 'compose.yaml'), item('here', 'compose.yaml'), item('gone', '/nope/compose.yaml'), item('odd', path.join(dir, 'secret.txt')), item('far', 'compose.yaml', 'srv-1')]);
  assert.deepEqual(list.map((s) => [s.name, s.files.length]), [['far', 0], ['gone', 0], ['here', 1], ['odd', 0]]);
  await assert.rejects(compose.act(list[0], 'up', quiet()), /not on this PC/);
  fs.rmSync(dir, { recursive: true });
});

test('tasks keep their output, report failure and can be cancelled', async () => {
  const jobs = createJobs({ maxLines: 3 });
  const a = jobs.start('a', async ({ log }) => { log('1\n2\n3\n4'); throw new Error('broke'); });
  await a.finished;
  assert.deepEqual((({ status, from, next, lines }) => ({ status, from, next, lines }))(jobs.read(a.id, 0)), { status: 'failed', from: 2, next: 5, lines: ['3', '4', 'broke'] });
  assert.deepEqual(jobs.read(a.id, 4).lines, ['broke']);
  const b = jobs.start('b', (j) => follow(process.execPath, ['-e', 'console.log("on");setTimeout(()=>{},60000)'], j));
  while (!jobs.read(b.id).lines.length) await new Promise((r) => { setTimeout(r, 50); });
  jobs.cancel(b.id);
  await b.finished;
  assert.equal(jobs.read(b.id).status, 'cancelled');
  assert.equal(jobs.read('nope'), null);
});

test('sign-in: right, wrong, too many tries, change and turn off', async () => {
  const dir = temp();
  const files = { vaultFile: path.join(dir, 'v.json'), settingsFile: path.join(dir, 's.json') };
  let clock = 1e6;
  const auth = createAuth({ store: createStore(files), now: () => clock });
  assert.equal(auth.allows(''), true, 'off by default');
  await assert.rejects(auth.change({ user: 'me', password: 'short' }), /at least 8/);
  const token = await auth.change({ user: 'me', password: 'correct horse' });
  assert.ok(!fs.readFileSync(files.settingsFile, 'utf8').includes('correct horse'), 'the password itself is never stored');
  assert.deepEqual([auth.allows(''), auth.allows('guess'), auth.allows(token)], [false, false, true]);
  assert.equal(auth.allows(await auth.signIn('ME', 'correct horse')), true);
  for (let i = 0; i < 5; i++) await assert.rejects(auth.signIn('me', 'wrong'), { status: 401 });
  await assert.rejects(auth.signIn('me', 'correct horse'), { status: 429 });
  clock += 31000;
  await auth.signIn('me', 'correct horse');
  await assert.rejects(auth.change({ user: '', current: 'wrong' }), { status: 403 });
  const again = createAuth({ store: createStore(files), now: () => clock });
  assert.equal(again.allows(token), false, 'a restart signs everyone out');
  clock += 25 * 3600000;
  assert.equal(auth.allows(token), false, 'unused for a day');
  await auth.change({ user: '', current: 'correct horse' });
  assert.equal(auth.allows(''), true);
  fs.rmSync(dir, { recursive: true });
});

test('while passwords are never shown, saving a form does not wipe them', async () => {
  const dir = temp();
  const s = createStore({ vaultFile: path.join(dir, 'v.json'), settingsFile: path.join(dir, 's.json') });
  const link = await s.addCustom({ name: 'x', password: 'p' });
  await s.setPasswords('never');
  await s.updateCustom(link.id, { name: 'y', password: '' });
  assert.deepEqual([s.vault.custom[0].name, s.vault.custom[0].password], ['y', 'p']);
  await s.setPasswords('show');
  await s.updateCustom(link.id, { name: 'y', password: '' });
  assert.equal(s.vault.custom[0].password, '');
  await assert.rejects(s.setPasswords('sometimes'), /unknown/);
  fs.rmSync(dir, { recursive: true });
});
