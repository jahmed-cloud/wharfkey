'use strict';
// Compose projects: the ones written in Wharfkey (kept in its "stacks" folder), and the ones already
// running whose files are on this PC. On SSH servers, compose runs on the server itself.

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { sshArgs } = require('./client');

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ACTIONS = {
  up: [['up', '-d']],
  update: [['pull'], ['up', '-d', '--force-recreate']],
  down: [['down']],
};

// Runs a program and hands every line to log. Cancelling ends the whole process tree.
function follow(cmd, args, { cwd, env, input, log, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, windowsHide: true });
    const lines = (stream) => {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (d) => {
        const parts = (rest + d).split(/\r\n|\n|\r/);
        rest = parts.pop();
        // eslint-disable-next-line no-control-regex
        parts.forEach((l) => log(l.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')));
      });
      stream.on('end', () => rest && log(rest));
    };
    lines(child.stdout);
    lines(child.stderr);
    const stop = () => (process.platform === 'win32' ? spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }) : child.kill());
    if (signal) signal.addEventListener('abort', stop, { once: true });
    child.on('error', (e) => reject(e.code === 'ENOENT' ? new Error(`${cmd} is not installed on this PC`) : e));
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', stop);
      if (code) reject(new Error(`${path.basename(cmd)} ended with error ${code}`));
      else resolve();
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

function createCompose({ dir, connections, run = follow }) {
  const folder = (name) => {
    if (!NAME.test(name)) throw bad('Use small letters, digits, dashes and underscores for the name');
    return path.join(dir, name);
  };
  const readable = (file) => fs.readFile(file, 'utf8').catch(() => '');

  async function own() {
    const names = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const list = await Promise.all(names.filter((d) => d.isDirectory() && NAME.test(d.name)).map(async (d) => {
      const conn = JSON.parse(await readable(path.join(dir, d.name, 'wharfkey.json')) || '{}').conn || 'podman';
      return { name: d.name, conn, own: true, files: [path.join(dir, d.name, 'compose.yaml')], folder: path.join(dir, d.name) };
    }));
    return list;
  }

  // items: containers of every engine. Adds projects started elsewhere, when their files can be read here.
  async function list(items) {
    const stacks = await own();
    for (const c of items) {
      if (c.groupKind !== 'compose' || stacks.some((s) => s.name === c.groupLabel && s.conn === c.conn)) continue;
      const files = String(c.configFiles || '').split(',').filter(Boolean).map((f) => (path.isAbsolute(f) ? f : path.join(c.workingDir || '.', f)));
      const here = (c.conn === 'podman' || c.conn === 'docker') && files.length > 0 && files.every((f) => /\.ya?ml$/i.test(f));
      const found = here && (await Promise.all(files.map((f) => fs.access(f).then(() => true, () => false)))).every(Boolean);
      stacks.push({ name: c.groupLabel, conn: c.conn, own: false, files: found ? files : [], folder: found ? c.workingDir || path.dirname(files[0]) : '' });
    }
    return stacks.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function read(stack) {
    return { yaml: (await Promise.all(stack.files.map(readable))).join('\n---\n'), env: stack.own ? await readable(path.join(stack.folder, '.env')) : '' };
  }

  async function save({ name, conn, yaml, env, isNew }) {
    const at = folder(name);
    connections.get(conn);
    if (typeof yaml !== 'string' || !/^\s*services\s*:/m.test(yaml)) throw bad('A compose file needs a “services:” part');
    if (yaml.length > 500000 || String(env || '').length > 100000) throw bad('That file is too long');
    const exists = await fs.access(at).then(() => true, () => false);
    if (isNew && exists) throw bad(`There is already a project called ${name}`);
    await fs.mkdir(at, { recursive: true });
    await fs.writeFile(path.join(at, 'compose.yaml'), yaml.replace(/\r\n/g, '\n'), 'utf8');
    if (typeof env === 'string') await fs.writeFile(path.join(at, '.env'), env.replace(/\r\n/g, '\n'), 'utf8');
    await fs.writeFile(path.join(at, 'wharfkey.json'), JSON.stringify({ conn }), 'utf8');
  }

  // Deletes the files Wharfkey wrote, nothing else. Containers must be removed first.
  async function forget(name) {
    const at = folder(name);
    for (const f of ['compose.yaml', '.env', 'wharfkey.json']) await fs.rm(path.join(at, f), { force: true });
    await fs.rmdir(at).catch(() => {}); // stays if you put other files there
  }

  async function act(stack, action, job) {
    const steps = ACTIONS[action];
    if (!steps) throw bad('unknown action');
    const c = connections.get(stack.conn);
    if (!stack.files.length) throw bad('The compose file of this project is not on this PC, so Wharfkey can only start and stop it');
    if (c.kind === 'server' && c.server.type === 'ssh') return remote(stack, steps, c.server, job);
    const cmd = c.kind === 'podman' ? 'podman' : 'docker';
    const env = { PODMAN_COMPOSE_WARNING_LOGS: 'false' };
    if (c.kind === 'server') {
      env.DOCKER_HOST = `tcp://${c.server.host}:${c.server.port || (c.server.type === 'tls' ? 2376 : 2375)}`;
      if (c.server.type === 'tls') Object.assign(env, { DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: c.server.certDir });
    }
    for (const step of steps) {
      job.log(`> ${cmd} compose ${step.join(' ')}`);
      await run(cmd, ['compose', ...stack.files.flatMap((f) => ['-f', f]), '-p', stack.name, ...step], { cwd: stack.folder, env, ...job }).catch((e) => {
        if (cmd === 'docker' && /not installed/.test(e.message)) throw new Error('Compose needs the docker command on this PC. Without it, use an SSH connection to the server.');
        throw e;
      });
    }
    return undefined;
  }

  // The name was checked against NAME above, so it is safe inside the remote command.
  async function remote(stack, steps, server, job) {
    const at = `"$HOME/.wharfkey/stacks/${stack.name}"`;
    const ssh = (command, input) => run('ssh', [...sshArgs(server), command], { input, ...job });
    job.log(`Copying the files to ${server.name}`);
    const { yaml, env } = await read(stack);
    await ssh(`umask 077; mkdir -p ${at} && cat > ${at}/compose.yaml`, yaml);
    await ssh(`umask 077; cat > ${at}/.env`, env);
    for (const step of steps) {
      job.log(`> compose ${step.join(' ')} on ${server.name}`);
      await ssh(`cd ${at} && if command -v docker >/dev/null 2>&1; then docker compose -p ${stack.name} ${step.join(' ')}; else podman compose -p ${stack.name} ${step.join(' ')}; fi`);
    }
  }

  return { list, read, save, forget, act };
}

module.exports = { createCompose, follow };
