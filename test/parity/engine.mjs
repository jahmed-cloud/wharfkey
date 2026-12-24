// A made-up Docker engine. Remembers what it was asked.
import http from 'node:http';

const id = (n) => String(n).repeat(64).slice(0, 64);
const project = (name, service, extra) => ({ 'com.docker.compose.project': name, 'com.docker.compose.service': service, ...extra });

function world() {
  const box = (n, name, Image, State, Labels, Ports, Env, extra = {}) => ({
    row: { Id: id(n), Names: [`/${name}`], Image, ImageID: `sha256:${id(n)}`, State, Status: State === 'running' ? 'Up 2 hours' : 'Exited (3) 2 days ago', Labels, Ports, NetworkSettings: { Networks: { bridge: {} } }, Mounts: [], ...extra },
    detail: { Config: { Env, ExposedPorts: Object.fromEntries(Ports.map((p) => [`${p.PrivatePort}/${p.Type}`, {}]).concat([['9999/udp', {}]])) }, State: { StartedAt: '2026-11-24T13:00:15.123456789+05:30', ExitCode: 0, Health: { Status: 'healthy' } } },
  });
  const tcp = (PublicPort, PrivatePort, IP = '127.0.0.1') => ({ IP, PrivatePort, PublicPort, Type: 'tcp' });
  return [
    box('a1', 'shop-web-1', 'shop/web:2', 'running', project('shop', 'web', { 'com.docker.compose.depends_on': 'api:service_started:false', 'com.docker.compose.project.working_dir': '/nowhere', 'com.docker.compose.project.config_files': 'compose.yaml' }), [tcp(41080, 80, '0.0.0.0'), tcp(41080, 80, '::'), tcp(41443, 8443)], ['ADMIN_EMAIL=a@shop.test', 'ADMIN_PASSWORD=p@ss word', 'SECRET_KEY=k', 'PATH=/bin']),
    box('a2', 'shop-api-1', 'shop/api:2', 'running', project('shop', 'api', { 'com.docker.compose.depends_on': 'db:service_healthy:true,cache:service_started:false' }), [tcp(41000, 8000)], ['API_TOKEN=t0k', 'DATABASE_URL=postgres://shop:pw@db/shop']),
    box('a3', 'shop-db-1', 'postgres:17', 'exited', project('shop', 'db'), [tcp(41432, 5432)], ['POSTGRES_USER=shop', 'POSTGRES_PASSWORD=pw/1', 'POSTGRES_DB=shop'], { Mounts: [{ Type: 'volume', Name: 'shop_data' }] }),
    box('a4', 'shop-cache-1', 'redis:7', 'exited', project('shop', 'cache'), [{ PrivatePort: 6379, Type: 'tcp' }], []),
    box('b1', 'mysql', 'mysql:8', 'running', { 'portal.group': 'data', 'portal.url': 'http://localhost:{port}/admin' }, [tcp(41432, 3306)], ['MYSQL_ROOT_PASSWORD=root/pw', 'MYSQL_DATABASE=app']),
    box('c1', 'plain', 'nginx', 'created', {}, [], []),
  ];
}

export async function engine() {
  const boxes = world();
  const seen = [];
  const execs = new Map();
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const u = new URL(req.url, 'http://x');
    const path = decodeURIComponent(u.pathname);
    const json = (o, status = 200) => { res.statusCode = status; res.end(JSON.stringify(o)); };
    if (req.method !== 'GET') seen.push({ call: `${req.method} ${path}`, query: Object.fromEntries(u.searchParams), body: body.length > 2000 ? `${body.length} bytes` : body.length ? JSON.parse(body) : '' });
    const found = boxes.find((b) => path.startsWith(`/containers/${b.row.Id}`));
    const rest = found && path.slice(12 + 64);
    if (path === '/version') return json({ Version: '27.4.1', Os: 'linux', Arch: 'amd64', Platform: { Name: 'Docker Engine - Community' }, Components: [{ Name: 'Engine' }] });
    if (path === '/containers/json') return json(boxes.map((b) => b.row));
    if (rest === '/json') return json(found.detail);
    if (rest === '/stats') return json({ cpu_stats: { cpu_usage: { total_usage: 5e9 } }, memory_stats: { usage: 5000, stats: { inactive_file: 1000 } } });
    if (rest === '/logs') { const f = (n, t) => Buffer.concat([Buffer.from([n, 0, 0, 0, 0, 0, 0, t.length]), Buffer.from(t)]); return res.end(Buffer.concat([f(1, 'out\n'), f(2, 'err\n')])); }
    if (/^\/(start|stop|restart)$/.test(rest || '')) { found.row.State = rest === '/stop' ? 'exited' : 'running'; found.row.Status = 'Up 1 second'; res.statusCode = 204; return res.end(); }
    if (rest === '/exec') { execs.set('e1', JSON.parse(body).Cmd[2]); return json({ Id: 'e1' }, 201); }
    if (path === '/exec/e1/start') { const t = `ran: ${execs.get('e1')}\n`; return res.write(Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0, 0, t.length]), Buffer.from(t)])); } // never ended, like Podman
    if (path === '/exec/e1/json') return json({ Running: false, ExitCode: 7 });
    if (found && req.method === 'DELETE') { boxes.splice(boxes.indexOf(found), 1); res.statusCode = 204; return res.end(); }
    if (path === '/containers/create') { if (u.searchParams.get('name') === 'taken') return json({ message: 'Conflict. The container name "/taken" is already in use' }, 409); return json({ Id: id('d1') }, 201); }
    if (path === `/containers/${id('d1')}/start`) { res.statusCode = 204; return res.end(); }
    if (path === '/images/json') return json([{ Id: `sha256:${id('a1')}`, RepoTags: ['shop/web:2', 'shop/web:latest'], Size: 100, Created: 5 }, { Id: `sha256:${id('9')}`, RepoTags: ['<none>:<none>'], Size: 7, Created: 9 }, { Id: `sha256:${id('8')}`, RepoTags: null, Size: 8, Created: 10 }, { Id: `sha256:${id('7')}`, RepoTags: ['nginx:latest'], Size: 30, Created: 1 }]);
    if (path === '/images/search') return u.searchParams.get('term') === 'offline' ? json({ message: 'lookup index.docker.io: no such host' }, 500) : json([{ name: 'redis', description: 'Fast', star_count: 3, is_official: true }, { Name: 'x/redis', Stars: 1, Official: '' }]);
    if (path === '/images/load') return res.end('{"stream":"Loaded image: shop/web:2"}\n');
    if (path === '/images/create') return res.end(u.searchParams.get('fromImage') === 'broken' ? '{"errorDetail":{"message":"manifest unknown"},"error":"manifest unknown"}' : '{"status":"Pulling from library","id":"latest"}\r\n{"status":"Downloading","id":"l1","progressDetail":{"current":5,"total":10}}\r\n{"status":"Status: Downloaded"}\r\n');
    if (path === '/images/prune') return json({ SpaceReclaimed: 12345 });
    if (/^\/images\/.+\/get$/.test(path)) return res.end(Buffer.alloc(300000, 7));
    if (/^\/images\/.+\/tag$/.test(path)) return json(null, 201);
    if (/^\/images\/.+\/json$/.test(path)) return path.includes('missing') || path.includes('broken') ? json({ message: 'no such image' }, 404) : json({ Config: { ExposedPorts: { '80/tcp': {} }, Volumes: { '/data': {} }, Env: ['PATH=/bin', 'NODE_VERSION=20', 'MODE=x', 'APP_SECRET=s'], Cmd: ['run'] } });
    if (path.startsWith('/images/') && req.method === 'DELETE') return path.includes('used') ? json({ message: 'image is in use' }, 409) : json([]);
    if (path === '/volumes') return json({ Volumes: [{ Name: 'shop_data', CreatedAt: '2026-11-02T10:00:00Z' }, { Name: id('9f'), CreatedAt: '2026-12-01T10:00:00+01:00' }, { Name: 'old' }] });
    if (path === '/networks') return json([{ Name: 'shop', Driver: 'bridge', IPAM: { Config: [{ Subnet: '172.18.0.0/16' }] } }, { Name: 'bridge', Driver: 'bridge', IPAM: { Config: [] } }]);
    if (/^\/(volumes|networks)\//.test(path)) return path.includes('busy') ? json({ message: 'in use' }, 409) : json({}, path.endsWith('create') ? 201 : 200);
    return json({ message: `no such thing: ${path}` }, 404);
  });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  return { port: srv.address().port, seen, close: () => { srv.closeAllConnections(); srv.close(); } };
}
