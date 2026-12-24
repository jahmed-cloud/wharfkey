'use strict';
// Docker against a small stand-in for its API, Kubernetes against a stand-in for kubectl.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const { createClient } = require('../lib/client');
const { createDocker } = require('../lib/docker');
const { createKube } = require('../lib/kube');

const WEB = 'a'.repeat(64);
const DB = 'b'.repeat(64);

function frame(stream, text) {
  const head = Buffer.alloc(8);
  head[0] = stream;
  head.writeUInt32BE(Buffer.byteLength(text), 4);
  return Buffer.concat([head, Buffer.from(text)]);
}

async function fakeDocker(platform = 'Docker Engine - Community') {
  const label = (service, extra) => ({ 'com.docker.compose.project': 'shop', 'com.docker.compose.service': service, ...extra });
  const box = {
    [WEB]: { Id: WEB, Names: ['/shop-web-1'], Image: 'nginx', State: 'running', Status: 'Up 1 hour', Labels: label('web', { 'com.docker.compose.depends_on': 'db:service_started:false' }),
      Ports: [{ IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8088, Type: 'tcp' }, { IP: '::', PrivatePort: 80, PublicPort: 8088, Type: 'tcp' }] },
    [DB]: { Id: DB, Names: ['/shop-db-1'], Image: 'mysql:8', State: 'exited', Status: 'Exited (1) 2 hours ago', Labels: label('db'), Ports: [{ IP: '127.0.0.1', PrivatePort: 3306, PublicPort: 3307, Type: 'tcp' }] },
  };
  const env = { [WEB]: ['ADMIN_USER=boss', 'ADMIN_PASSWORD=s3cret'], [DB]: ['MYSQL_ROOT_PASSWORD=rootpw', 'MYSQL_DATABASE=shop'] };
  const posts = [];
  const srv = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://docker');
    const json = (o) => res.end(JSON.stringify(o));
    if (pathname === '/version') return json({ Version: '27', Platform: { Name: platform }, Components: [] });
    if (pathname === '/containers/json') return json(Object.values(box));
    const [, , id, action] = pathname.split('/');
    if (req.method === 'POST') {
      posts.push(`${action} ${box[id].Names[0]}`);
      box[id].State = action === 'stop' ? 'exited' : 'running';
      res.statusCode = 204;
      return res.end();
    }
    if (action === 'json') return json({ Config: { Env: env[id] }, State: { StartedAt: '2026-01-01T00:00:00Z', ExitCode: 0 } });
    if (action === 'stats') return json({ cpu_stats: { cpu_usage: { total_usage: 2.5e9 } }, memory_stats: { usage: 5000, stats: { inactive_file: 1000 } } });
    if (action === 'logs') return res.end(Buffer.concat([frame(1, 'out\n'), frame(2, 'err\n')]));
    res.statusCode = 404;
    return json({ message: 'no' });
  });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  const client = createClient({ host: '127.0.0.1', port: srv.address().port });
  return { client, docker: createDocker({ client }), posts, close: () => { client.close(); srv.closeAllConnections(); srv.close(); } };
}

test('docker: containers, logins, order, CPU and logs', async () => {
  const { docker, posts, close } = await fakeDocker();
  const { items } = await docker.list();
  const [web, db] = items;
  assert.deepEqual([web.group, web.service, web.published.length, web.published[0].lanExposed], ['docker:shop', 'web', 1, true]);
  assert.deepEqual([web.logins[0].user, web.logins[0].password], ['boss', 's3cret']);
  assert.equal(db.published[0].connection, 'mysql://root:rootpw@localhost:3307/shop');
  assert.equal(db.logins[0].user, 'root');
  assert.deepEqual(await docker.stats(), [{ id: WEB, cpu: 2.5, memory: 4000 }]);
  assert.equal(await docker.logs(WEB, 10), 'out\nerr\n');
  await docker.groupAction(items, 'start');
  await docker.groupAction(items, 'stop');
  assert.deepEqual(posts, ['start /shop-db-1', 'start /shop-web-1', 'stop /shop-web-1', 'stop /shop-db-1']);
  close();
});

test('docker: an API served by Podman is not listed twice', async () => {
  const { docker, close } = await fakeDocker('Podman Engine');
  assert.deepEqual((await docker.list()).items, []);
  assert.deepEqual(await docker.stats(), []);
  close();
});

test('docker on a server: addresses point at the server, and local-only ports say so', async () => {
  const { client, close } = await fakeDocker('Podman Engine');
  const { items: [web, db] } = await createDocker({ client, conn: 'srv-1', place: 'Test server', server: 'box.lan' }).list();
  assert.deepEqual([web.group, web.place, web.published[0].url, web.published[0].lanExposed], ['srv-1:shop', 'Test server', 'http://box.lan:8088', false]);
  assert.deepEqual([db.published[0].url, db.published[0].connection, db.published[0].note], ['', '', 'Only reachable on the server itself']);
  close();
});

const b64 = (s) => Buffer.from(s).toString('base64');
const workload = (kind, namespace, name, replicas, containers, annotations) => ({
  kind, metadata: { namespace, name, annotations }, status: { readyReplicas: replicas },
  spec: { replicas, template: { metadata: { labels: { app: name } }, spec: { containers } } },
});
const service = (name, spec) => ({ kind: 'Service', metadata: { namespace: 'shop', name }, spec: { selector: { app: name }, ...spec } });

function fakeKube() {
  const calls = [];
  const settings = { kube: { contexts: {}, showSystemNamespaces: false } };
  const objects = { items: [
    workload('Deployment', 'shop', 'web', 2, [{ image: 'nginx', ports: [{ name: 'http', containerPort: 8080 }], env: [{ name: 'ADMIN_USER', value: 'boss' }, { name: 'ADMIN_PASSWORD', valueFrom: { secretKeyRef: { name: 'web-login', key: 'pw' } } }] }]),
    workload('StatefulSet', 'shop', 'db', 0, [{ image: 'postgres:16', envFrom: [{ secretRef: { name: 'db-login' } }] }], { 'portal.local/replicas': '3' }),
    workload('Deployment', 'kube-system', 'coredns', 1, [{ image: 'coredns' }]),
    service('web', { type: 'NodePort', ports: [{ port: 80, targetPort: 'http', nodePort: 30080 }] }),
    service('db', { ports: [{ port: 5432 }] }),
    { kind: 'Ingress', metadata: { namespace: 'shop', name: 'web' }, spec: { rules: [{ host: 'shop.test', http: { paths: [{ path: '/', backend: { service: { name: 'web' } } }] } }] } },
  ] };
  const exec = async (cmd, args) => {
    calls.push(args.join(' '));
    const ok = (o) => ({ code: 0, out: typeof o === 'string' ? o : JSON.stringify(o), err: '', both: String(o) });
    if (args[0] === 'version') return ok({ clientVersion: { gitVersion: 'v1.31.0' } });
    if (args[0] === 'config') {
      return ok({ 'current-context': 'kind-dev',
        clusters: [{ name: 'l', cluster: { server: 'https://127.0.0.1:6443' } }, { name: 'r', cluster: { server: 'https://prod.example.com' } }],
        contexts: [{ name: 'kind-dev', context: { cluster: 'l' } }, { name: 'prod', context: { cluster: 'r' } }] });
    }
    if (args.includes('secret')) return ok({ items: [{ metadata: { name: 'web-login' }, data: { pw: b64('pw1') } }, { metadata: { name: 'db-login' }, data: { POSTGRES_USER: b64('shop'), POSTGRES_PASSWORD: b64('pw2') } }] });
    return ok(args.includes('get') ? objects : 'a line');
  };
  const spawnFn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    child.kill = () => child.emit('exit', 0);
    setImmediate(() => child.stdout.emit('data', 'Forwarding from 127.0.0.1'));
    return child;
  };
  return { kube: createKube({ exec, spawnFn, getSettings: () => settings }), calls, settings };
}

test('kubernetes: reads local clusters only, with addresses and logins from secrets', async () => {
  const { kube, calls, settings } = fakeKube();
  await kube.refresh();
  const { items, contexts } = kube.snapshot();
  assert.deepEqual(contexts.map((c) => [c.name, c.local, c.enabled]), [['kind-dev', true, true], ['prod', false, false]]);
  assert.ok(!calls.some((c) => c.includes('--context prod')), 'the remote cluster was never contacted');
  assert.deepEqual(items.map((i) => [i.name, i.state]), [['web', 'running'], ['db', 'stopped']]);
  assert.deepEqual(items[0].published.map((p) => p.url), ['http://localhost:30080', 'http://shop.test/']);
  assert.deepEqual(items.map((i) => i.logins.map((l) => [l.user, l.password])[0]), [['boss', 'pw1'], ['shop', 'pw2']]);
  settings.kube.showSystemNamespaces = true;
  await kube.refresh();
  assert.equal(kube.snapshot().items.length, 3);
});

test('kubernetes: stop remembers the number of copies, start restores it', async () => {
  const { kube, calls } = fakeKube();
  await kube.refresh();
  const at = { context: 'kind-dev', namespace: 'shop' };
  await kube.itemAction({ ...at, kind: 'Deployment', name: 'web' }, 'stop');
  await kube.itemAction({ ...at, kind: 'StatefulSet', name: 'db' }, 'start');
  assert.deepEqual(calls.filter((c) => /scale|annotate/.test(c)).map((c) => c.replace('--context kind-dev -n shop ', '')), [
    'annotate deployment/web portal.local/replicas=2 --overwrite', 'scale deployment/web --replicas=0', 'scale statefulset/db --replicas=3',
  ]);
  await assert.rejects(kube.itemAction({ context: 'prod', namespace: 'shop', kind: 'Deployment', name: 'web' }, 'stop'), /not switched on/);
  await assert.rejects(kube.itemAction({ ...at, namespace: '--all', kind: 'Deployment', name: 'web' }, 'stop'), /bad request/);
});

test('kubernetes: port-forward gives a ready connection string', async () => {
  const { kube } = fakeKube();
  await kube.refresh();
  const { localPort } = await kube.forwardStart({ context: 'kind-dev', namespace: 'shop', service: 'db', port: 5432 });
  const forward = () => kube.snapshot().items.find((i) => i.name === 'db').forwards[0];
  assert.equal(forward().active.connection, `postgresql://shop:pw2@localhost:${localPort}/shop`);
  kube.forwardStop(forward().key);
  assert.equal(forward().active, null);
});
