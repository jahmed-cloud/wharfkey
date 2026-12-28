// Compose, Images, Volumes, Networks and Activity pages, with their dialogs.

import { ago, api, ask, askText, button, bytes, copy, dialog, h, icon, iconBtn, labelled, options, table, toast } from './ui.js';

const LOCAL = new Set(['podman', 'docker']);
const sign = (name) => h('span', { class: 'tile' }, icon(name));

export function connectionsOf(state) {
  return [
    state.podman.installed && { conn: 'podman', name: 'Podman', ok: state.podman.ok },
    state.docker.available && !state.docker.isPodman && { conn: 'docker', name: 'Docker', ok: state.docker.ok },
    ...state.servers.map((s) => ({ conn: s.conn, name: s.name, ok: s.ok, type: s.type })),
  ].filter(Boolean);
}

// app: { ui, state(), apps(), redraw(), reload(), go() }
export function createManagePages(app) {
  const { ui } = app;
  const data = new Map(); // "images:podman" -> { value, error, loading }
  const pick = { image: '', filter: 'named', results: null, searching: false, volume: '', network: '' };

  const all = () => connectionsOf(app.state());
  // Those of the machine chosen in the menu. Kubernetes has no pages here.
  const inView = () => all().filter((c) => app.inView(c.conn));
  function conn() {
    const list = inView().length ? inView() : all();
    if (!list.some((c) => c.conn === ui.conn)) ui.conn = (list.find((c) => c.ok) || list[0] || { conn: '' }).conn;
    return ui.conn;
  }
  const nameOf = (id) => (all().find((c) => c.conn === id) || { name: '' }).name;

  // Loads once per page visit; "again" keeps showing the old list while the new one is on its way.
  function get(key, path, again) {
    const d = data.get(key) || { value: null, error: '', loading: false, fresh: false };
    data.set(key, d);
    if ((d.fresh && !again) || d.loading) return d;
    Object.assign(d, { loading: true, fresh: true });
    api('GET', path).then((value) => Object.assign(d, { value, error: '', at: Date.now() }), (e) => Object.assign(d, { error: e.message }))
      .then(() => {
        d.loading = false;
        app.redraw();
      });
    return d;
  }
  function stale() {
    for (const d of data.values()) d.fresh = false;
  }

  // Adding up the disk space keeps an engine busy for seconds, so an answer is good for a while.
  function diskOf(c) {
    const known = data.get(`disk:${c}`);
    if (known && known.value && Date.now() - known.at < 5 * 60000) return known;
    return get(`disk:${c}`, `/api/disk?conn=${c}`);
  }
  function measureAgain() {
    for (const [key, d] of data) if (key.startsWith('disk:')) Object.assign(d, { at: 0, fresh: false });
  }

  async function doIt(work, message) {
    try {
      const r = await work();
      if (message) toast(typeof message === 'function' ? message(r) : message);
      return r;
    } catch (e) {
      toast(e.message, true);
      return undefined;
    } finally {
      stale();
      app.redraw();
      app.reload();
    }
  }

  // -- Tasks with live output ------------------------------------------------------------------

  function follow(id, title) {
    const log = h('pre', { class: 'output', tabindex: '0', 'aria-label': 'Output' });
    const bar = h('progress', { max: 1, 'aria-label': 'Progress' });
    const status = h('p', { class: 'hint', role: 'status' }, 'Working…');
    const cancel = button('Cancel', () => api('POST', '/api/jobs/cancel', { id }).catch(() => {}), { cls: 'quiet' });
    let next = 0;
    let open = true;
    const box = dialog(title, [status, bar, log], { wide: true, actions: [cancel, button('Close', () => box.close(), { cls: 'primary' })], onClose: () => { open = false; } });
    const step = async () => {
      let j;
      try {
        j = await api('GET', `/api/jobs?id=${id}&from=${next}`);
      } catch (e) {
        if (!e.status && open) { // the connection was gone for a moment; the task goes on
          status.textContent = 'Waiting for Wharfkey…';
          setTimeout(step, 2000);
          return;
        }
        status.textContent = e.message;
        bar.hidden = true;
        cancel.hidden = true;
        return;
      }
      next = j.next;
      const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      if (j.lines.length) log.append(`${j.lines.join('\n')}\n`);
      if (atEnd) log.scrollTop = log.scrollHeight;
      if (j.progress === null) bar.removeAttribute('value');
      else bar.value = j.progress;
      if (j.status === 'running') {
        status.textContent = 'Working… You can close this; it keeps going. Find it again under Activity.';
        if (open) setTimeout(step, 700);
        return;
      }
      bar.hidden = true;
      cancel.hidden = true;
      status.textContent = { done: 'Finished.', failed: 'This did not work. The reason is at the end of the output.', cancelled: 'Cancelled.' }[j.status];
      status.className = j.status === 'failed' ? 'bad' : 'hint';
      stale();
      measureAgain();
      app.reload();
    };
    step();
  }

  async function startJob(path, body, title) {
    try {
      const { job } = await api('POST', path, body);
      follow(job, title);
      return true;
    } catch (e) {
      toast(e.message, true);
      return false;
    }
  }

  function activityPage() {
    const { jobs } = app.state();
    if (!jobs.length) return h('div', { class: 'empty' }, sign('activity'), h('b', {}, 'Nothing has run yet'), h('p', {}, 'Pulling images, storing them and compose actions show up here with their output.'));
    const word = { running: 'Working', done: 'Finished', failed: 'Failed', cancelled: 'Cancelled' };
    return table(['Task', 'Where', 'Status', 'Last message', ''], jobs.map((j) => h('tr', {},
      h('td', {}, h('b', {}, j.title)), h('td', {}, j.place),
      h('td', { class: j.status === 'failed' ? 'bad' : '' }, h('span', { class: 'status-line' }, j.status === 'running' ? icon('loader', 'spin') : null, word[j.status], j.progress !== null ? ` ${Math.round(j.progress * 100)}%` : '')),
      h('td', { class: 'command', title: j.last }, j.last),
      h('td', { class: 'right' }, button('Output', () => follow(j.id, j.title), { cls: 'small' })))));
  }

  // -- Shared bits -----------------------------------------------------------------------------

  function place() {
    const list = inView();
    conn();
    if (list.length < 2) return null;
    return h('select', { 'aria-label': 'Engine or server', 'data-fk': 'conn', onchange: (ev) => {
      ui.conn = ev.target.value;
      pick.results = null;
      app.redraw();
    } }, options(list.map((c) => [c.conn, c.ok ? c.name : `${c.name} (not reachable)`]), ui.conn));
  }

  function body(d, build) {
    if (d.value && d.error) return [h('p', { class: 'warn gap' }, `This list may be out of date: ${d.error}`), build(d.value)].flat();
    if (d.value) return build(d.value);
    if (d.error) return h('p', { class: 'warn' }, d.error);
    return h('p', { class: 'faint' }, 'Loading…');
  }
  const users = (list) => (list.length ? h('span', { title: list.join('\n') }, list.slice(0, 2).join(', '), list.length > 2 ? ` and ${list.length - 2} more` : '') : h('span', { class: 'faint' }, 'Not used'));
  const nothing = () => h('div', { class: 'empty' }, sign('server'), h('b', {}, 'No engine to manage'), h('p', {}, 'Install Podman or Docker on this PC, or add a machine under Machines.'));

  // -- Disk space ------------------------------------------------------------------------------

  function diskSpace(c) {
    const d = diskOf(c);
    const rows = d.value ? d.value.disk : [];
    const find = (key) => rows.find((r) => r.key === key);
    const card = (key, title, name, free, action) => {
      const r = find(key);
      return h('div', { class: 'disk' }, sign(name), h('span', { class: 'two-lines' }, h('small', {}, title),
        h('b', {}, r ? bytes(r.size) : '…'), h('small', {}, !r ? 'Measuring' : r.free >= 1024 ** 2 ? `${bytes(r.free)} ${free}` : 'All in use')), r && r.free >= 1024 ** 2 ? action : null);
    };
    if (d.error && !d.value) return null; // an engine that cannot tell
    return h('section', { class: 'disk-space', 'aria-label': `Disk space on ${nameOf(c)}` },
      card('images', 'Images', 'box', 'unused', button('Show', () => {
        pick.filter = 'unused';
        app.redraw();
      }, { cls: 'small quiet' })),
      card('cache', 'Build cache', 'layers', 'unused', button('Clean up', async () => {
        if (await ask('Clean up the build cache?', `What no build on ${nameOf(c)} uses at this moment is removed. Images, containers and volumes stay. The next build of each image takes longer, because it starts from the beginning.`, 'Clean up')) startJob('/api/disk/clean', { conn: c }, 'Clean up the build cache');
      }, { cls: 'small tonal' })),
      card('volumes', 'Volumes', 'database', 'unused', button('Show', () => app.go('volumes'), { cls: 'small quiet' })),
      card('containers', 'Containers', 'cluster', 'in stopped ones'));
  }

  // -- Images ----------------------------------------------------------------------------------

  const pull = (image) => startJob('/api/images/pull', { conn: conn(), image }, `Pull ${image}`);

  async function search() {
    if (!pick.image.trim()) return;
    Object.assign(pick, { searching: true, results: null });
    app.redraw();
    try {
      pick.results = (await api('GET', `/api/images/search?conn=${conn()}&term=${encodeURIComponent(pick.image)}`)).results;
    } catch (e) {
      toast(e.message, true);
    }
    pick.searching = false;
    app.redraw();
  }

  function imagesPage() {
    if (!all().length) return nothing();
    const c = conn();
    const d = get(`images:${c}`, `/api/images?conn=${c}`);
    const files = get('archives', '/api/archives');
    const words = ui.words;
    const list = (d.value ? d.value.images : []).filter((i) => !words || [...i.tags, ...i.usedBy].join(' ').toLowerCase().includes(words));
    const filters = { named: ['Named', (i) => i.tags.length > 0], used: ['In use', (i) => i.usedBy.length > 0], unused: ['Not used', (i) => i.tags.length > 0 && !i.usedBy.length], unnamed: ['Unnamed', (i) => !i.tags.length] };
    const shown = list.filter(filters[pick.filter][1]);
    const unnamed = list.filter((i) => !i.tags.length && !i.usedBy.length);
    const unused = list.filter((i) => !i.usedBy.length);
    return [
      h('section', {},
        h('form', { class: 'toolbar wrap', onsubmit: (ev) => {
          ev.preventDefault();
          if (pick.image.trim()) pull(pick.image.trim());
        } }, place(),
        h('input', { class: 'grow', placeholder: 'Image to pull, such as nginx or postgres:17', 'aria-label': 'Image to pull', value: pick.image, 'data-fk': 'pull', spellcheck: 'false', autocomplete: 'off', oninput: (ev) => { pick.image = ev.target.value; } }),
        h('button', { class: 'btn primary', type: 'submit' }, icon('pull'), 'Pull'), button('Search Docker Hub', search, { busy: pick.searching, cls: 'tonal' })),
        pick.results ? h('div', { class: 'results' }, h('div', { class: 'section-head' }, h('h2', {}, `Found on Docker Hub (${pick.results.length})`), button('Close', () => {
          pick.results = null;
          app.redraw();
        }, { cls: 'small' })),
        pick.results.length ? table(['Image', 'About', 'Stars', ''], pick.results.map((r) => h('tr', {},
          h('td', {}, h('b', {}, r.name.replace(/^docker\.io\/(library\/)?/, '')), r.official ? h('span', { class: 'tag' }, 'Official') : null),
          h('td', { class: 'about' }, r.about), h('td', {}, r.stars.toLocaleString()), h('td', { class: 'right' }, button('Pull', () => pull(r.name), { cls: 'small' })))))
          : h('p', { class: 'faint' }, 'Nothing found.')) : null),
      words ? null : diskSpace(c),
      h('section', {},
        h('div', { class: 'toolbar wrap' },
          h('div', { class: 'segments', role: 'group', 'aria-label': 'Show' }, Object.entries(filters).map(([id, [text, test]]) => h('button', { type: 'button', 'aria-pressed': String(pick.filter === id), 'data-fk': `img:${id}`, onclick: () => {
            pick.filter = id;
            app.redraw();
          } }, pick.filter === id ? icon('check') : null, text, h('span', { class: 'count' }, list.filter(test).length)))),
          h('span', { class: 'spacer' }),
          unnamed.length ? button(`Remove unnamed (${unnamed.length})`, async () => {
            if (await ask(`Remove ${unnamed.length} unnamed images?`, `They are leftovers from builds and older versions on ${nameOf(c)}. Images in use are kept.`, 'Remove')) doIt(() => api('POST', '/api/images/prune', { conn: c, all: false }), (r) => `Removed. ${bytes(r.freed)} freed.`).then(measureAgain);
          }, { cls: 'small' }) : null,
          unused.length > unnamed.length ? button('Remove all unused', async () => {
            const names = unused.filter((i) => i.tags.length).map((i) => i.tags[0]);
            if (await ask('Remove all unused images?', `No container on ${nameOf(c)} uses these:\n\n${names.slice(0, 15).join('\n')}${names.length > 15 ? `\nand ${names.length - 15} more` : ''}\n\nImages you built yourself cannot be downloaded again.`, 'Remove all', { danger: true })) doIt(() => api('POST', '/api/images/prune', { conn: c, all: true }), (r) => `Removed. ${bytes(r.freed)} freed.`).then(measureAgain);
          }, { cls: 'small' }) : null),
        body(d, () => (shown.length ? table(['Image', 'Size', 'Created', 'Used by', ''], shown.map((i) => {
          const ref = i.tags[0] || i.id;
          return h('tr', {},
            h('td', { class: 'breaks' }, i.tags.length ? i.tags.map((t) => h('div', { class: 'mono' }, t)) : h('span', { class: 'mono faint' }, i.id.replace('sha256:', '').slice(0, 12))),
            h('td', { class: 'num' }, bytes(i.size)), h('td', {}, ago(i.created)), h('td', {}, users(i.usedBy)),
            h('td', { class: 'row-actions' },
              button('Run', () => runDialog(ref), { cls: 'small' }),
              iconBtn('drive', `Store ${ref} as a file`, () => startJob('/api/images/store', { conn: c, ref }, `Store ${ref}`)),
              iconBtn('tag', `Give ${ref} another name`, async () => {
                const target = await askText('Give this image another name', 'New name', i.tags[0] || '', 'Add name');
                if (target && target !== i.tags[0]) doIt(() => api('POST', '/api/images/tag', { conn: c, ref, target }), 'Name added');
              }),
              iconBtn('trash', i.usedBy.length ? `Used by ${i.usedBy.join(', ')}` : `Remove ${ref}`, async () => {
                if (await ask('Remove this image?', i.tags.join('\n') || ref, 'Remove', { danger: true })) doIt(async () => { for (const t of i.tags.length ? i.tags : [i.id]) await api('POST', '/api/images/remove', { conn: c, ref: t }); }, 'Image removed');
              }, { disabled: i.usedBy.length > 0 })));
        })) : h('p', { class: 'faint' }, 'No image here.')))),
      h('section', {}, h('h2', {}, 'Stored as files'),
        body(files, (v) => [v.files.length ? table(['File', 'Size', 'Stored', ''], v.files.map((f) => h('tr', {},
          h('td', { class: 'mono breaks' }, f.name), h('td', { class: 'num' }, bytes(f.size)), h('td', {}, ago(f.storedAt)),
          h('td', { class: 'row-actions' }, button(`Load into ${nameOf(c)}`, () => startJob('/api/archives/load', { conn: c, name: f.name }, `Load ${f.name}`), { cls: 'small' }),
            iconBtn('trash', `Delete ${f.name}`, async () => {
              if (await ask('Delete this file?', `${f.name}\n\nThis cannot be undone.`, 'Delete', { danger: true })) doIt(() => api('POST', '/api/archives/remove', { name: f.name }), 'File deleted');
            }))))) : null,
        h('p', { class: 'hint' }, `Files are kept in ${v.dir}. An image stored here can be loaded without internet, also into another engine. You can put .tar files from elsewhere in that folder too.`)])),
    ];
  }

  // -- Run a container -------------------------------------------------------------------------

  function runDialog(image = '') {
    const short = (ref) => ref.split('@')[0].split('/').pop().split(':')[0].replace(/[^a-zA-Z0-9_.-]/g, '');
    const area = (name, placeholder, rows = 2) => h('textarea', { name, rows, placeholder, class: 'mono', spellcheck: 'false' });
    const c = conn();
    const where = h('select', { name: 'conn' }, options(all().map((x) => [x.conn, x.name]), c));
    const net = h('select', { name: 'networkName' }, options([['', 'Default']], ''));
    const f = h('form', { class: 'form', id: 'run-form' },
      h('div', { class: 'two' }, labelled('Image', h('input', { name: 'image', required: true, value: image, placeholder: 'nginx:latest', spellcheck: 'false', autocomplete: 'off' }), 'Pulled first if it is not there yet'), labelled('Name', h('input', { name: 'name', value: image.startsWith('sha256') ? '' : short(image), placeholder: 'Optional', autocomplete: 'off' }))),
      all().length > 1 ? labelled('Where', where) : null,
      h('div', { class: 'two' }, labelled('Ports', area('ports', '8080:80'), 'One per line. This side : inside the container'), labelled('Storage', area('volumes', 'my-data:/var/lib/data'), 'Volume or folder : path inside. Without it, data is lost with the container')),
      labelled('Settings', area('env', 'POSTGRES_PASSWORD=secret', 3), 'Environment variables, one NAME=value per line'),
      h('div', { class: 'two' }, labelled('Restart', h('select', { name: 'restart' }, options([['unless-stopped', 'Unless I stop it'], ['no', 'Never'], ['on-failure', 'After an error'], ['always', 'Always']], 'unless-stopped'))), labelled('Network', net)),
      labelled('Command', h('input', { name: 'command', placeholder: 'Leave empty to use the image’s own', spellcheck: 'false', class: 'mono' })),
      h('label', { class: 'switch' }, h('input', { type: 'checkbox', role: 'switch', name: 'network', checked: !LOCAL.has(c) }), h('span', {}, 'Other machines on the network may reach the ports')));
    const box = dialog('Run a container', f, { actions: [button('Cancel', () => box.close(), { cls: 'quiet' }), h('button', { class: 'btn primary', type: 'submit', form: 'run-form' }, 'Run')] });
    const at = (name) => f.elements.namedItem(name);

    // Fills in what the image itself says it needs, without touching anything already typed.
    async function suggest() {
      const ref = at('image').value.trim();
      if (!ref) return;
      const target = where.value;
      let info;
      try {
        info = await api('GET', `/api/images/details?conn=${target}&ref=${encodeURIComponent(ref)}`);
      } catch {
        return; // not pulled yet
      }
      if (!at('ports').value) {
        const lines = [];
        for (const p of info.ports.filter((x) => x.endsWith('/tcp')).slice(0, 5).map((x) => parseInt(x, 10))) {
          let host = p < 1024 ? 8000 + p : p;
          if (LOCAL.has(target)) {
            const check = await api('GET', `/api/port?port=${host}`).catch(() => null);
            if (check && check.status !== 'free' && check.next) host = check.next;
          }
          lines.push(`${host}:${p}`);
        }
        if (!at('ports').value) at('ports').value = lines.join('\n');
      }
      if (!at('volumes').value) at('volumes').value = info.volumes.map((v) => `${at('name').value || short(ref)}${v.replace(/[^a-zA-Z0-9]+/g, '-').replace(/-$/, '')}:${v}`).join('\n');
    }
    const networks = () => api('GET', `/api/networks?conn=${where.value}`).then(({ networks: list }) => net.replaceChildren(...options([['', 'Default'], ...list.filter((n) => !n.builtIn).map((n) => [n.name, n.name])], ''))).catch(() => {});
    at('image').addEventListener('change', () => {
      if (!at('name').value) at('name').value = short(at('image').value);
      suggest();
    });
    where.addEventListener('change', () => {
      at('network').checked = !LOCAL.has(where.value);
      networks();
    });
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const form = Object.fromEntries(['image', 'name', 'ports', 'volumes', 'env', 'restart', 'networkName', 'command'].map((k) => [k, at(k).value]));
      if (await startJob('/api/containers/run', { ...form, conn: where.value, network: at('network').checked }, `Run ${form.name || form.image}`)) box.close();
    });
    networks();
    suggest();
  }

  // -- Volumes and networks --------------------------------------------------------------------

  function addForm(kind, placeholder) {
    return h('form', { class: 'toolbar wrap', onsubmit: (ev) => {
      ev.preventDefault();
      const name = pick[kind].trim();
      if (name) {
        doIt(() => api('POST', `/api/${kind}s/create`, { conn: conn(), name }), `Created ${name}`).then((r) => {
          if (r) pick[kind] = '';
          app.redraw();
        });
      }
    } }, place(), h('input', { placeholder, 'aria-label': placeholder, value: pick[kind], 'data-fk': `new-${kind}`, autocomplete: 'off', spellcheck: 'false', oninput: (ev) => { pick[kind] = ev.target.value; } }), h('button', { class: 'btn', type: 'submit' }, 'Create'));
  }

  function volumesPage() {
    if (!all().length) return nothing();
    const c = conn();
    const d = get(`volumes:${c}`, `/api/volumes?conn=${c}`);
    return [addForm('volume', 'Name of a new volume'), body(d, ({ volumes }) => {
      const list = volumes.filter((v) => !ui.words || `${v.name} ${v.usedBy.join(' ')}`.toLowerCase().includes(ui.words));
      return list.length ? table(['Volume', 'Created', 'Used by', ''], list.map((v) => h('tr', {},
        h('td', { class: 'breaks' }, v.anonymous ? [h('span', { class: 'mono' }, `${v.name.slice(0, 12)}…`), h('small', { class: 'block' }, 'Made automatically for a container')] : h('b', {}, v.name)),
        h('td', {}, ago(v.created)), h('td', {}, users(v.usedBy)),
        h('td', { class: 'row-actions' }, iconBtn('trash', v.usedBy.length ? `Used by ${v.usedBy.join(', ')}` : `Delete ${v.name}`, async () => {
          if (await ask('Delete this volume?', `${v.name} and all data in it are deleted. This cannot be undone.`, 'Delete', { danger: true })) doIt(() => api('POST', '/api/volumes/remove', { conn: c, name: v.name }), 'Volume deleted');
        }, { disabled: v.usedBy.length > 0 }))))) : h('p', { class: 'faint' }, 'No volumes.');
    })];
  }

  function networksPage() {
    if (!all().length) return nothing();
    const c = conn();
    const d = get(`networks:${c}`, `/api/networks?conn=${c}`);
    return [addForm('network', 'Name of a new network'), body(d, ({ networks }) => table(['Network', 'Kind', 'Addresses', 'Used by', ''],
      networks.filter((n) => !ui.words || `${n.name} ${n.usedBy.join(' ')}`.toLowerCase().includes(ui.words)).map((n) => h('tr', {},
        h('td', {}, h('b', {}, n.name)), h('td', {}, n.driver), h('td', { class: 'mono' }, n.subnet || '–'), h('td', {}, users(n.usedBy)),
        h('td', { class: 'row-actions' }, n.builtIn ? h('small', {}, 'Built in') : iconBtn('trash', n.usedBy.length ? `Used by ${n.usedBy.join(', ')}` : `Delete ${n.name}`, async () => {
          if (await ask(`Delete ${n.name}?`, 'No container uses this network.', 'Delete', { danger: true })) doIt(() => api('POST', '/api/networks/remove', { conn: c, name: n.name }), 'Network deleted');
        }, { disabled: n.usedBy.length > 0 }))))))];
  }

  // -- Compose ---------------------------------------------------------------------------------

  const EXAMPLE = 'services:\n  web:\n    image: nginx:latest\n    ports:\n      - "127.0.0.1:8080:80"\n    restart: unless-stopped\n';

  const act = async (s, action) => {
    const check = {
      update: [`Update ${s.name}?`, 'Newer images are pulled and its containers are created again. Data in volumes is kept.', 'Update'],
      down: [`Remove ${s.name}?`, 'Its containers and network are removed. Volumes and the compose file are kept, so you can start it again.', 'Remove'],
    }[action];
    if (!check || await ask(...check)) startJob('/api/stacks/act', { name: s.name, conn: s.conn, action }, `${{ up: 'Start', update: 'Update', down: 'Remove' }[action]} ${s.name}`);
  };

  async function stackDialog(s) {
    let files = { yaml: EXAMPLE, env: '' };
    if (s) {
      try {
        files = await api('GET', `/api/stacks/file?name=${encodeURIComponent(s.name)}&conn=${s.conn}`);
      } catch (e) {
        return toast(e.message, true);
      }
    }
    const readOnly = Boolean(s && !s.own);
    const f = h('form', { class: 'form', id: 'stack-form' },
      s ? null : h('div', { class: 'two' }, labelled('Name', h('input', { name: 'name', required: true, pattern: '[a-z0-9][a-z0-9_\\-]*', placeholder: 'my-app', title: 'Small letters, digits, dashes and underscores', autocomplete: 'off' })),
        labelled('Where', h('select', { name: 'conn' }, options(all().map((x) => [x.conn, x.name]), conn())))),
      labelled(readOnly ? s.files.join(', ') : 'Compose file', h('textarea', { name: 'yaml', rows: 18, class: 'mono code', spellcheck: 'false', readonly: readOnly }, files.yaml)),
      readOnly ? h('p', { class: 'hint' }, 'This file belongs to a project on your PC, so it is only shown here. Change it in your editor, then use Start.')
        : labelled('.env file', h('textarea', { name: 'env', rows: 4, class: 'mono code', spellcheck: 'false', placeholder: files.envHidden ? 'Hidden, because passwords are never shown. Leave empty to keep it.' : 'DB_PASSWORD=secret' }, files.env), 'Optional. Values for ${NAME} in the compose file'));
    const save = async (start) => {
      if (!f.reportValidity()) return;
      const at = (n) => f.elements.namedItem(n).value;
      const name = s ? s.name : at('name');
      const target = s ? s.conn : at('conn');
      try {
        await api('POST', '/api/stacks/save', { name, conn: target, yaml: at('yaml'), env: files.envHidden && !at('env') ? null : at('env'), isNew: !s });
      } catch (e) {
        toast(e.message, true);
        return;
      }
      box.close();
      stale();
      app.redraw();
      if (start) startJob('/api/stacks/act', { name, conn: target, action: 'up' }, `Start ${name}`);
      else toast('Saved');
    };
    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      save(false);
    });
    const typed = () => ['yaml', 'env'].map((n) => (f.elements.namedItem(n) || { value: '' }).value).join('\0');
    const before = typed();
    const box = dialog(s ? s.name : 'New compose project', f, { wide: true, changed: () => typed() !== before, actions: readOnly ? [button('Copy folder path', () => copy(s.folder, 'Folder path')), button('Close', () => box.close(), { cls: 'primary' })]
      : [button('Save', () => save(false)), button('Save and start', () => save(true), { cls: 'primary' })] });
    return undefined;
  }

  function composePage() {
    if (!all().length) return nothing();
    const d = get('stacks', '/api/stacks');
    return [body(d, ({ stacks }) => {
      const list = stacks.filter((s) => app.inView(s.conn) && (!ui.words || s.name.includes(ui.words)));
      if (!list.length) return h('div', { class: 'empty' }, sign('layers'), h('b', {}, 'No compose projects yet'), h('p', {}, 'Write or paste a compose file, and start all its containers together.'));
      return table(['Project', 'Where', 'Status', ''], list.map((s) => {
        const running = app.apps().find((a) => a.conn === s.conn && a.name === s.name);
        const known = s.files.length > 0;
        return h('tr', {},
          h('td', { class: 'breaks' }, running ? h('button', { type: 'button', class: 'name', onclick: () => app.go('apps', running.key) }, s.name) : h('b', {}, s.name), h('small', { class: 'block' }, s.own ? 'Written in Wharfkey' : known ? s.files[0] : 'Its compose file is not on this PC')),
          h('td', {}, nameOf(s.conn)),
          h('td', {}, running ? `${running.running} of ${running.total} running` : 'Not started'),
          h('td', { class: 'row-actions' }, known ? [
            button('Start', () => act(s, 'up'), { cls: 'small go', name: 'play', title: 'Create and start what is missing' }),
            button('Update', () => act(s, 'update'), { cls: 'small', title: 'Pull newer images and create the containers again' }),
            button('Remove', () => act(s, 'down'), { cls: 'small', disabled: !running, title: 'Remove the containers, keep volumes and the file' }),
            button(s.own ? 'Edit' : 'View', () => stackDialog(s), { cls: 'small' })] : null,
          s.own ? iconBtn('trash', running ? 'Remove the containers first' : `Delete the file of ${s.name}`, async () => {
            if (await ask('Delete this compose file?', `The file of ${s.name} is deleted. This cannot be undone.`, 'Delete', { danger: true })) doIt(() => api('POST', '/api/stacks/forget', { name: s.name }), 'Deleted');
          }, { disabled: Boolean(running) }) : null));
      }));
    })];
  }

  // -- Machines --------------------------------------------------------------------------------

  // One command that installs Wharfkey on the other machine and joins it. See src/invite.rs.
  const FROM = 'https://github.com/jahmed-cloud/wharfkey/releases/latest/download';
  const SYSTEMS = {
    linux: ['Linux', (code) => `curl -fsSL ${FROM}/install-agent.sh | sudo sh -s -- ${code}`, 'For Podman without root, leave out “sudo”.'],
    windows: ['Windows', (code) => `& ([scriptblock]::Create((irm ${FROM}/install-agent.ps1))) ${code}`, 'In PowerShell. As administrator, it opens the firewall for the agent too.'],
    mac: ['Mac', (code) => `curl -fsSL ${FROM}/install-agent.sh | sh -s -- ${code}`, 'In Terminal.'],
    ready: ['Has Wharfkey', (code) => `wharfkey agent join ${code} --startup`, 'If Wharfkey 2.1 or newer is already installed there.'],
  };

  async function machineDialog() {
    let invite;
    try {
      invite = await api('POST', '/api/machines/invite');
    } catch (e) {
      toast(e.message, true);
      return;
    }
    let system = 'linux';
    let open = true;
    const tabs = h('div', { class: 'segments', role: 'group', 'aria-label': 'The other machine' });
    const command = h('code', { class: 'command-text', tabindex: '0', 'aria-label': 'Command' });
    const hint = h('p', { class: 'hint' });
    const drawCommand = () => {
      tabs.replaceChildren(...Object.entries(SYSTEMS).map(([id, [text]]) => h('button', { type: 'button', 'aria-pressed': String(id === system), onclick: () => {
        system = id;
        drawCommand();
        tabs.querySelector('[aria-pressed=true]').focus();
      } }, id === system ? icon('check') : null, text)));
      command.textContent = SYSTEMS[system][1](invite.code);
      hint.textContent = SYSTEMS[system][2];
    };
    drawCommand();
    const address = h('input', { name: 'address', placeholder: '192.168.1.20', autocomplete: 'off', spellcheck: 'false', required: true });
    const problem = h('p', { class: 'bad', role: 'alert' });
    const find = h('button', { type: 'submit', class: 'btn tonal' }, 'Find it');
    const content = h('div', { class: 'form steps' },
      h('div', { class: 'step' }, h('span', { class: 'step-number' }, '1'), h('div', {}, h('h3', {}, 'Run this on the other machine'), tabs,
        h('div', { class: 'command-box' }, command, button('Copy', () => copy(command.textContent, 'Command'), { cls: 'primary small', name: 'copy' })), hint)),
      h('div', { class: 'step' }, h('span', { class: 'step-number' }, '2'), h('div', {}, h('h3', {}, 'It shows up here by itself'),
        h('p', { class: 'status-line', role: 'status' }, icon('loader', 'spin'), 'Waiting for the machine…'),
        h('p', { class: 'hint' }, 'The command works once, for 30 minutes. You can close this window; it still works.'),
        h('details', { open: !invite.listening }, h('summary', {}, 'It does not show up?'),
          h('p', { class: 'hint' }, 'A firewall on this PC may be in the way. The command then tells you the address of the machine. Enter it here:'),
          h('form', { class: 'port-check', onsubmit: async (ev) => {
            ev.preventDefault();
            problem.textContent = '';
            find.disabled = true;
            try {
              await api('POST', '/api/machines/claim', { address: address.value });
              await look();
            } catch (e) {
              problem.textContent = e.message;
            }
            find.disabled = false;
          } }, h('label', { class: 'field' }, h('span', {}, 'Address'), address), find), problem))));
    const other = button('Other ways', () => {
      box.close();
      serverDialog();
    }, { cls: 'quiet' });
    const box = dialog('Add a machine', content, { wide: true, actions: [other, button('Close', () => box.close(), { cls: 'quiet' })], onClose: () => { open = false; } });

    function finished(s) {
      open = false;
      app.reload();
      content.replaceChildren(h('div', { class: 'empty' }, h('span', { class: 'tile' }, icon(s.ok ? 'check' : 'warning')), h('b', {}, s.ok ? `${s.name} is connected` : `${s.name} joined, but it does not answer yet`),
        h('p', {}, s.ok ? `${s.status.name} ${s.status.version}, ${s.count === 1 ? '1 container' : `${s.count} containers`}.` : s.status.reason)));
      box.el.querySelector('.dialog-actions').replaceChildren(h('span', { class: 'spacer' }), button('Add another', () => {
        box.close();
        machineDialog();
      }, { cls: 'quiet' }), button('Show its apps', () => {
        box.close();
        app.lookAt(s.conn);
        app.go('apps');
      }, { cls: 'primary' }));
    }
    async function look() {
      const now = await api('GET', '/api/machines/invite').catch(() => null);
      if (open && now && now.added) finished(now.added);
      return now;
    }
    (async () => {
      while (open) {
        await new Promise((r) => { setTimeout(r, 1500); });
        if (open) await look();
      }
    })();
  }

  // -- Other ways to connect -------------------------------------------------------------------

  function serverDialog() {
    const kinds = {
      agent: ['Join code of an agent', 'When Wharfkey is already installed there: run “wharfkey agent” on the other machine, and paste the code it shows.'],
      ssh: ['SSH', 'Works if you can sign in to the server with an SSH key. Nothing has to be opened there.'],
      tls: ['Docker port with certificates', 'For a server whose Docker listens on port 2376 with TLS.'],
      tcp: ['Open Docker port', 'Not protected: anyone on your network can take over a server with an open Docker port. Only for closed test networks.'],
    };
    const hint = h('small', {});
    const type = h('select', { name: 'type' }, options(Object.entries(kinds).map(([k, [t]]) => [k, t]), 'agent'));
    const code = labelled('Join code', h('textarea', { name: 'code', rows: 3, class: 'mono', placeholder: 'wk1-…', autocomplete: 'off', spellcheck: 'false' }), 'Works once, for 15 minutes');
    const host = labelled('Server name or IP address', h('input', { name: 'host', placeholder: '192.168.1.20', autocomplete: 'off', spellcheck: 'false' }));
    const hostHint = h('small', {}, 'Only needed if the address in the code does not work');
    host.append(hostHint);
    const user = labelled('User', h('input', { name: 'user', placeholder: 'root', autocomplete: 'off', spellcheck: 'false' }));
    const key = labelled('SSH key file', h('input', { name: 'keyFile', placeholder: 'Leave empty for your usual key', spellcheck: 'false', autocomplete: 'off' }));
    const cert = labelled('Folder with certificates', h('input', { name: 'certDir', placeholder: 'C:\\certs\\server', spellcheck: 'false', autocomplete: 'off' }), 'Must contain ca.pem, cert.pem and key.pem');
    const port = h('input', { name: 'port', type: 'number', min: 1, max: 65535 });
    const result = h('p', { role: 'status', class: 'hint' });
    const userAndPort = h('div', { class: 'two' }, user, labelled('Port', port));
    const f = h('form', { class: 'form', id: 'server-form' },
      h('label', { class: 'field' }, h('span', {}, 'Connection'), type, hint), code,
      h('div', { class: 'two' }, host, labelled('Show it as', h('input', { name: 'name', placeholder: 'Test server', autocomplete: 'off', maxlength: 60 }), 'Optional')),
      userAndPort, key, cert, result);
    const draw = () => {
      const t = type.value;
      hint.textContent = kinds[t][1];
      hint.className = t === 'tcp' ? 'warn' : '';
      const agent = t === 'agent';
      code.hidden = !agent;
      code.querySelector('textarea').required = agent;
      host.querySelector('input').required = !agent;
      host.querySelector('span').textContent = agent ? 'Address' : 'Server name or IP address';
      hostHint.hidden = !agent;
      userAndPort.hidden = agent;
      test.hidden = agent;
      result.textContent = '';
      user.hidden = t !== 'ssh';
      key.hidden = t !== 'ssh';
      cert.hidden = t !== 'tls';
      port.placeholder = { ssh: '22', tls: '2376', tcp: '2375' }[t] || '';
    };
    const values = () => Object.fromEntries(['type', 'code', 'host', 'name', 'user', 'port', 'keyFile', 'certDir'].map((k) => [k, f.elements.namedItem(k).value]));
    const attempt = async (path, done) => {
      if (!f.reportValidity()) return;
      result.className = 'hint';
      result.textContent = 'Connecting…';
      try {
        done(await api('POST', path, values()));
      } catch (e) {
        result.className = 'bad';
        result.textContent = e.message;
      }
    };
    const add = () => attempt('/api/servers', (s) => {
      box.close();
      toast(s.ok ? `Added ${s.name}` : `Added ${s.name}, but it does not answer yet: ${s.status.reason}`, !s.ok);
      app.reload();
    });
    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      add();
    });
    const test = button('Test connection', () => attempt('/api/servers/test', (v) => { result.textContent = `It works: Docker ${v.version} on ${v.os} ${v.arch}.`; }));
    type.addEventListener('change', draw);
    draw();
    const box = dialog('Other ways to connect', f, { actions: [test, button('Connect', add, { cls: 'primary' })] });
  }

  return {
    pages: { compose: composePage, images: imagesPage, volumes: volumesPage, networks: networksPage, activity: activityPage },
    visited: stale, runDialog, serverDialog, stackDialog, machineDialog, doIt,
  };
}
