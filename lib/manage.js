'use strict';
// Images, volumes, networks and new containers on one engine, through the Docker Engine API.

const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { demux } = require('./docker');

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const enc = encodeURIComponent;
const IMAGE = /^[a-z0-9][a-z0-9._\-/:@]{0,298}$/i;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const need = (re, value, message) => {
  if (typeof value !== 'string' || !re.test(value)) throw bad(message);
  return value;
};
const imageName = (v) => need(IMAGE, String(v || '').trim(), 'That is not a valid image name. Examples: nginx, postgres:17, ghcr.io/owner/app:latest');

// "ghcr.io:443/a/b:1.2" -> ["ghcr.io:443/a/b", "1.2"]
function splitTag(image) {
  if (image.includes('@')) return [image, ''];
  const at = image.lastIndexOf(':');
  return at > image.lastIndexOf('/') ? [image.slice(0, at), image.slice(at + 1)] : [image, 'latest'];
}

// The engine may be cut off from the internet while this PC is not, for example behind a VPN.
const explain = (message) => (/name resolution|no such host|server misbehaving|lookup \S+/i.test(message)
  ? `${message}\n\nThe engine cannot reach the internet: it cannot look up addresses. If this PC can, a VPN or firewall is usually in the way.` : message);

const lines = (text) => String(text || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

// 'run "two words" x' -> ['run', 'two words', 'x']
function words(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] !== undefined ? m[2] : m[3]);
  return out;
}

// The form's text fields -> what the engine wants. windowsPaths: Podman's machine sees C:\ as /mnt/c.
function containerSpec(form, { windowsPaths = false } = {}) {
  const image = imageName(form.image);
  const name = String(form.name || '').trim();
  if (name) need(NAME, name, 'A name may only contain letters, digits, dots, dashes and underscores');
  const ExposedPorts = {};
  const PortBindings = {};
  for (const line of lines(form.ports)) {
    const m = line.match(/^(?:(\d+):)?(\d+)(?:\/(tcp|udp))?$/);
    const ports = m && [m[1] || m[2], m[2]].map(Number);
    if (!m || ports.some((p) => p < 1 || p > 65535)) throw bad(`Port “${line}” should look like 8080:80 (this side : inside)`);
    const inside = `${ports[1]}/${m[3] || 'tcp'}`;
    ExposedPorts[inside] = {};
    (PortBindings[inside] ||= []).push({ HostIp: form.network === true ? '' : '127.0.0.1', HostPort: String(ports[0]) });
  }
  const Env = lines(form.env).map((l) => {
    if (!/^[A-Za-z_][^=\s]*=/.test(l)) throw bad(`Setting “${l}” should look like NAME=value`);
    return l;
  });
  const Binds = lines(form.volumes).map((l) => {
    const m = l.match(/^((?:[a-z]:[\\/])?[^:]+):(\/[^:]*)(?::(ro|rw))?$/i);
    if (!m) throw bad(`Storage “${l}” should look like data:/var/lib/data or C:\\folder:/data`);
    const drive = windowsPaths && m[1].match(/^([a-z]):[\\/](.*)$/i);
    const from = drive ? `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, '/')}` : m[1];
    return `${from}:${m[2]}${m[3] ? `:${m[3]}` : ''}`;
  });
  const restart = ['no', 'unless-stopped', 'always', 'on-failure'].includes(form.restart) ? form.restart : 'no';
  const Cmd = words(form.command);
  return {
    name,
    body: {
      Image: image, Env, ExposedPorts, ...(Cmd.length ? { Cmd } : {}),
      HostConfig: { PortBindings, Binds, RestartPolicy: { Name: restart }, ...(form.networkName ? { NetworkMode: need(NAME, form.networkName, 'That network name is not valid') } : {}) },
    },
  };
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function createManager({ client, windowsPaths = false, execLimit = 60000 }) {
  const containers = () => client.json('GET', '/containers/json?all=1', { timeout: 20000 });
  const nameOf = (c) => ((c.Names && c.Names[0]) || c.Id.slice(0, 12)).replace(/^\//, '');

  async function images() {
    const [list, all] = await Promise.all([client.json('GET', '/images/json', { timeout: 30000 }), containers()]);
    const used = new Map();
    for (const c of all) used.set(c.ImageID, [...(used.get(c.ImageID) || []), nameOf(c)]);
    return list.map((i) => ({ id: i.Id, tags: (i.RepoTags || []).filter((t) => !t.includes('<none>')), size: i.Size, created: i.Created, usedBy: used.get(i.Id) || [] }))
      .sort((a, b) => (a.tags[0] || '~').localeCompare(b.tags[0] || '~') || b.created - a.created);
  }

  // Reads the JSON lines Docker sends while it works. Errors arrive in there too, after a 200 answer.
  async function follow(res, { log, progress }) {
    const layers = new Map();
    let rest = '';
    let failure = '';
    const handle = (line) => {
      if (!line.trim()) return;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.error || m.errorDetail) failure = m.error || m.errorDetail.message;
      const text = m.status || m.stream || '';
      const d = m.progressDetail || {};
      if (m.id && d.total) {
        layers.set(m.id, [d.current || 0, d.total]);
        const all = [...layers.values()];
        progress(all.reduce((n, l) => n + l[0], 0) / all.reduce((n, l) => n + l[1], 0));
      } else if (text) log(m.id ? `${m.id}: ${text}` : text);
    };
    for await (const chunk of res) {
      const parts = (rest + chunk.toString('utf8')).split('\n');
      rest = parts.pop();
      parts.forEach(handle);
    }
    handle(rest);
    if (failure) throw new Error(explain(failure));
  }

  async function pull(name, job) {
    const [repo, tag] = splitTag(imageName(name));
    job.log(`Pulling ${repo}${tag ? `:${tag}` : ''}`);
    const res = await client.stream('POST', `/images/create?fromImage=${enc(repo)}${tag ? `&tag=${enc(tag)}` : ''}`, { timeout: 120000, signal: job.signal }).catch((e) => { throw new Error(explain(e.message)); });
    await follow(res, job);
    job.log('Done.');
  }

  const has = (image) => client.json('GET', `/images/${enc(image)}/json`).then(() => true, (e) => {
    if (e.engineStatus === 404) return false;
    throw e;
  });

  async function run(form, job) {
    const { name, body } = containerSpec(form, { windowsPaths });
    if (!(await has(body.Image))) await pull(body.Image, job);
    const made = await client.json('POST', `/containers/create${name ? `?name=${enc(name)}` : ''}`, { body, timeout: 60000 });
    job.log(`Created ${name || made.Id.slice(0, 12)}`);
    try {
      await client.raw('POST', `/containers/${made.Id}/start`, { timeout: 60000 });
    } catch (e) {
      await client.raw('DELETE', `/containers/${made.Id}?force=1`).catch(() => {}); // do not leave half a container behind
      throw e;
    }
    job.log('Started.');
  }

  async function save(ref, file, job) {
    const res = await client.stream('GET', `/images/${enc(imageName(ref))}/get`, { timeout: 300000, signal: job.signal });
    job.log(`Storing ${ref}`);
    try {
      await pipeline(res, fs.createWriteStream(`${file}.part`));
      await fs.promises.rename(`${file}.part`, file);
    } catch (e) {
      await fs.promises.rm(`${file}.part`, { force: true });
      throw e;
    }
    job.log(`Stored as ${path.basename(file)}`);
  }

  async function load(file, job) {
    const { size } = await fs.promises.stat(file);
    job.log(`Loading ${path.basename(file)}`);
    const body = fs.createReadStream(file);
    let sent = 0;
    body.on('data', (d) => {
      sent += d.length;
      job.progress(sent / size);
    });
    await follow(await client.stream('POST', '/images/load', { body, headers: { 'Content-Type': 'application/x-tar', 'Content-Length': size }, timeout: 900000, signal: job.signal }), job);
    job.log('Done.');
  }

  async function exec(id, command) {
    if (typeof command !== 'string' || !command.trim() || command.length > 5000) throw bad('Type a command first');
    const made = await client.json('POST', `/containers/${id}/exec`, { body: { AttachStdout: true, AttachStderr: true, Cmd: ['sh', '-c', command] } });
    const res = await client.stream('POST', `/exec/${made.Id}/start`, { body: { Detach: false, Tty: false } });
    const chunks = [];
    let size = 0;
    let ended = false;
    res.on('data', (d) => {
      size += d.length;
      if (size < 5e6) chunks.push(d);
    });
    res.on('close', () => { ended = true; });
    res.on('error', () => { ended = true; });
    // Podman does not close the connection when the command is done, so ask whether it still runs.
    let info;
    for (const until = Date.now() + execLimit; ;) {
      info = await client.json('GET', `/exec/${made.Id}/json`);
      if (!info.Running || Date.now() > until) break;
      await pause(150);
    }
    for (let i = 0, seen = -1; i < 20 && !ended && seen !== size; i++) { // let the last output arrive
      seen = size;
      await pause(100);
    }
    res.destroy();
    const output = demux(Buffer.concat(chunks)).slice(-200000);
    return info.Running ? { output: `${output}\n(still running after ${execLimit / 1000} seconds; it was left running in the container)`, exitCode: 0 } : { output, exitCode: info.ExitCode };
  }

  async function volumes() {
    const [list, all] = await Promise.all([client.json('GET', '/volumes'), containers()]);
    return ((list && list.Volumes) || []).map((v) => ({
      name: v.Name, created: v.CreatedAt ? Date.parse(v.CreatedAt) / 1000 : 0, anonymous: /^[0-9a-f]{64}$/.test(v.Name),
      usedBy: all.filter((c) => (c.Mounts || []).some((m) => m.Type === 'volume' && m.Name === v.Name)).map(nameOf),
    })).sort((a, b) => a.anonymous - b.anonymous || a.name.localeCompare(b.name));
  }

  async function networks() {
    const [list, all] = await Promise.all([client.json('GET', '/networks'), containers()]);
    return list.map((n) => ({
      name: n.Name, driver: n.Driver, subnet: (((n.IPAM && n.IPAM.Config) || [])[0] || {}).Subnet || '', builtIn: ['bridge', 'host', 'none', 'podman'].includes(n.Name),
      usedBy: all.filter((c) => c.NetworkSettings && c.NetworkSettings.Networks && n.Name in c.NetworkSettings.Networks).map(nameOf),
    })).sort((a, b) => a.name.localeCompare(b.name));
  }

  // Engines count freed space differently; both forms are understood.
  const freed = (r) => (r && (r.SpaceReclaimed || 0)) || 0;

  return {
    checkForm: (form) => containerSpec(form, { windowsPaths }),
    images, pull, run, save, load, exec, volumes, networks,
    async imageDetails(ref) {
      const i = await client.json('GET', `/images/${enc(imageName(ref))}/json`);
      const c = i.Config || {};
      return { ports: Object.keys(c.ExposedPorts || {}), volumes: Object.keys(c.Volumes || {}), env: (c.Env || []).filter((e) => !/^(PATH|HOME|LANG|GOSU_VERSION|.*_VERSION|.*_SHA256|container)=/.test(e)), command: c.Cmd || [] };
    },
    async search(term) {
      if (typeof term !== 'string' || !term.trim() || term.length > 100) throw bad('Type what to search for');
      const list = await client.json('GET', `/images/search?term=${enc(term.trim())}&limit=20`, { timeout: 20000 }).catch((e) => { throw Object.assign(e, { message: explain(e.message) }); });
      return (list || []).map((i) => ({ name: i.name || i.Name, about: i.description || i.Description || '', stars: i.star_count || i.Stars || 0, official: Boolean(i.is_official || i.Official) }));
    },
    tag(ref, target) {
      const [repo, tag] = splitTag(imageName(target));
      return client.raw('POST', `/images/${enc(imageName(ref))}/tag?repo=${enc(repo)}&tag=${enc(tag)}`);
    },
    removeImage: (ref) => client.raw('DELETE', `/images/${enc(imageName(ref))}`, { timeout: 60000 }),
    // Without "all": only leftovers that have no name any more.
    pruneImages: async (all) => ({ freed: freed(await client.json('POST', `/images/prune?filters=${enc(JSON.stringify({ dangling: [all ? 'false' : 'true'] }))}`, { timeout: 300000 })) }),
    removeContainer: (id, { force, volumes: withVolumes } = {}) => client.raw('DELETE', `/containers/${id}?force=${force ? 1 : 0}&v=${withVolumes ? 1 : 0}`, { timeout: 60000 }),
    inspect: (id) => client.json('GET', `/containers/${id}/json`),
    createVolume: (name) => client.json('POST', '/volumes/create', { body: { Name: need(NAME, name, 'That volume name is not valid') } }),
    removeVolume: (name) => client.raw('DELETE', `/volumes/${enc(need(NAME, name, 'That volume name is not valid'))}`),
    createNetwork: (name) => client.json('POST', '/networks/create', { body: { Name: need(NAME, name, 'That network name is not valid'), Driver: 'bridge' } }),
    removeNetwork: (name) => client.raw('DELETE', `/networks/${enc(need(NAME, name, 'That network name is not valid'))}`),
  };
}

module.exports = { createManager, containerSpec, splitTag, words, NAME, IMAGE };
