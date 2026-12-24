#!/usr/bin/env node
// Plays podman or kubectl, depending on the name it is started with. Linux and Mac only.
import fs from 'node:fs';
import path from 'node:path';

const me = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const line = args.join(' ');
const say = (o) => process.stdout.write(typeof o === 'string' ? o : JSON.stringify(o));
if (!/^(ps|inspect|machine list|stats|logs|version|config|info)|( get )/.test(line)) fs.appendFileSync(process.env.PARITY_CALLS, `${me} ${line}\n`);
const id = (n) => String(n).repeat(64).slice(0, 64);
const b64 = (s) => Buffer.from(s).toString('base64');

if (me === 'podman') {
  const compose = (service, extra) => ({ 'io.podman.compose.project': 'blog', 'io.podman.compose.service': service, 'com.docker.compose.project.working_dir': process.env.PARITY_FILES, 'com.docker.compose.project.config_files': 'compose.yaml', ...extra });
  const rows = [
    { Id: id('1a'), Names: ['blog_web_1'], Image: 'docker.io/library/ghost:5', State: 'running', StartedAt: 1795505415, ExitCode: 0, Labels: compose('web'), PodName: 'pod_blog', Ports: [{ host_ip: '', container_port: 2368, host_port: 42368, range: 1, protocol: 'tcp' }, { host_ip: '127.0.0.1', container_port: 7000, host_port: 47000, range: 3, protocol: 'tcp' }], ExposedPorts: { 9000: ['tcp', 'udp'], 80: ['tcp'], 2368: ['tcp'] } },
    { Id: id('1b'), Names: ['blog_migrate_1'], Image: 'ghost:5', State: 'exited', StartedAt: 1795505415, ExitCode: 0, Labels: compose('migrate'), PodName: 'pod_blog', Ports: null, ExposedPorts: null },
    { Id: id('2a'), Names: ['alone'], Image: 'grafana', State: 'exited', StartedAt: 5, ExitCode: 137, Labels: null, PodName: '', Ports: [{ host_ip: '127.0.0.1', container_port: 3000, host_port: 41000, range: 1, protocol: 'tcp' }] },
    { Id: id('0'), Names: ['infra'], IsInfra: true },
  ];
  // Remembers what was started and stopped.
  const file = `${process.env.PARITY_CALLS}.states`;
  const states = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const verb = args[0] === 'pod' ? args[1] : args[0];
  if (['start', 'stop', 'restart'].includes(verb) && !args.includes('alone')) {
    for (const r of rows) if (r.Names[0].startsWith('blog_web') && (args[0] === 'pod' || args.includes(r.Names[0]))) states[r.Names[0]] = verb === 'stop' ? 'exited' : 'running';
    fs.writeFileSync(file, JSON.stringify(states));
  }
  for (const r of rows) r.State = states[r.Names[0]] || r.State;
  if (args[0] === 'ps') say(rows);
  else if (args[0] === 'inspect') say(rows.filter((r) => args.includes(r.Id)).map((r) => ({ Id: r.Id, Config: { Env: r.Id === id('1a') ? ['GF_SECURITY_ADMIN_USER=admin', 'GF_SECURITY_ADMIN_PASSWORD=g', 'EMPTY_PASSWORD='] : ['PATH=/x'] }, State: { Health: r.Id === id('1a') ? { Status: 'starting' } : null } })));
  else if (line.startsWith('machine list')) say([{ Name: 'one', Default: false }, { Name: 'two', Default: true, Running: true }]);
  else if (args[0] === 'stats') say([{ id: '1a1a1a1a1a1a', cpu_time: '1m2.5s', mem_usage: '1.5MB / 33GB' }]);
  else if (args[0] === 'logs') { say('from podman\n'); process.stderr.write('and an error\n'); }
  else if (args[0] === 'info') say('unix:///nowhere.sock');
  else if (args[0] === 'compose') { say('Creating\u001b[32m web\u001b[0m\nDone\n'); process.exit(line.includes('fail') ? 5 : 0); }
  else if (args.includes('alone')) { process.stderr.write('Error: port 41000 is taken\n'); process.exit(125); }
} else {
  const work = (kind, name, replicas, containers, annotations) => ({ kind, metadata: { namespace: 'team', name, annotations }, status: { readyReplicas: Math.max(0, replicas - (name === 'slow' ? 1 : 0)) }, spec: { replicas, template: { metadata: { labels: { app: name } }, spec: { containers } } } });
  const svc = (name, spec, status) => ({ kind: 'Service', metadata: { namespace: 'team', name }, spec: { selector: { app: name }, ...spec }, status });
  if (args[0] === 'version') say({ clientVersion: { gitVersion: 'v1.31.0' } });
  else if (args[0] === 'config') say({ 'current-context': 'kind-dev', clusters: [{ name: 'l', cluster: { server: 'https://127.0.0.1:6443' } }, { name: 'r', cluster: { server: 'https://prod.example.com' } }], contexts: [{ name: 'kind-dev', context: { cluster: 'l' } }, { name: 'prod', context: { cluster: 'r' } }, { name: 'minikube-old', context: { cluster: 'gone' } }] });
  else if (line.includes('minikube-old')) { process.stderr.write('E1 first\nerror: something\nUnable to connect to the server: refused\n'); process.exit(1); }
  else if (line.includes(' get secret')) say({ items: [{ metadata: { name: 'login' }, data: { POSTGRES_USER: b64('team'), POSTGRES_PASSWORD: b64('kpw') } }] });
  else if (line.includes(' get ')) say({ items: [
    work('Deployment', 'web', 2, [{ image: 'nginx', ports: [{ name: 'http', containerPort: 8080 }], env: [{ name: 'ADMIN_USER', value: 'boss' }, { name: 'ADMIN_PASSWORD', valueFrom: { secretKeyRef: { name: 'login', key: 'POSTGRES_PASSWORD' } } }, { name: 'X', valueFrom: { fieldRef: {} } }] }]),
    work('Deployment', 'slow', 1, [{ image: 'a' }, { image: 'b' }]), work('StatefulSet', 'db', 0, [{ image: 'postgres:16', envFrom: [{ secretRef: { name: 'login' } }, { configMapRef: { name: 'c' } }] }], { 'portal.local/replicas': '3' }),
    { ...work('Deployment', 'dns', 1, [{ image: 'dns' }]), metadata: { namespace: 'kube-system', name: 'dns' } },
    svc('web', { type: 'LoadBalancer', ports: [{ port: 80, targetPort: 'http', nodePort: 30080 }, { port: 53, protocol: 'UDP' }] }, { loadBalancer: { ingress: [{ ip: '127.0.0.1' }] } }), svc('db', { type: 'NodePort', ports: [{ port: 5432, nodePort: 30432, name: 'sql' }] }), svc('slow', { ports: [{ port: 90 }] }), { kind: 'Service', metadata: { namespace: 'team', name: 'headless' }, spec: { ports: [{ port: 1 }] } },
    { kind: 'Ingress', metadata: { namespace: 'team', name: 'site' }, spec: { tls: [{ hosts: ['site.test'] }], rules: [{ host: 'site.test', http: { paths: [{ path: '/shop', backend: { service: { name: 'web' } } }] } }, { http: { paths: [{ path: '/', backend: { service: { name: 'web' } } }, { backend: { service: { name: 'other' } } }] } }] } },
  ] });
  else if (args.includes('port-forward')) { if (line.includes('svc/slow')) { process.stderr.write('error: unable to forward\n'); process.exit(1); } say(`Forwarding from 127.0.0.1:${args.at(-3).split(':')[0]} -> 1\n`); setInterval(() => {}, 1000); }
  else if (args.includes('logs')) say('[pod/web-1/web] line\n');
}
