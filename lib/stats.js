'use strict';
// CPU and memory of running containers. CPU is measured between two samples, because
// `podman stats` only reports the average since the container started.

// Go durations such as "2m39.25s", "115.4ms", "1h2m3s" -> seconds.
function durationSeconds(text) {
  const unit = { h: 3600, m: 60, s: 1, ms: 1e-3, us: 1e-6, 'µs': 1e-6, ns: 1e-9 };
  let total = 0;
  let found = false;
  for (const m of String(text || '').matchAll(/([\d.]+)(ms|us|µs|ns|h|m|s)/g)) {
    total += Number(m[1]) * unit[m[2]];
    found = true;
  }
  return found ? total : null;
}

// "97.41MB", "1.2GiB" -> bytes.
function sizeBytes(text) {
  const m = String(text || '').trim().match(/^([\d.]+)\s*([kmgt]?)(i?)b$/i);
  if (!m) return 0;
  const power = { '': 0, k: 1, m: 2, g: 3, t: 4 }[m[2].toLowerCase()];
  return Number(m[1]) * (m[3] ? 1024 : 1000) ** power;
}

function createStats({ sources, now = Date.now }) {
  const previous = new Map(); // key -> { cpu, at }
  let cache = { at: 0, value: {} };
  let pending = null;

  async function sample() {
    const out = {};
    const lists = await Promise.all(sources.map((s) => s.read().then((rows) => ({ rows, at: now(), engine: s.engine }), () => ({ rows: [], at: now(), engine: s.engine }))));
    const live = new Set();
    for (const { rows, at, engine } of lists) {
      for (const row of rows) {
        const key = `${engine}:${row.id.slice(0, 12)}`;
        live.add(key);
        const before = previous.get(key);
        const seconds = before ? (at - before.at) / 1000 : 0;
        const cpu = before && row.cpu !== null && row.cpu >= before.cpu && seconds > 0.5 ? ((row.cpu - before.cpu) / seconds) * 100 : null;
        out[key] = { cpu, memory: row.memory || 0 }; // memory 0 = the engine does not report it
        if (row.cpu !== null) previous.set(key, { cpu: row.cpu, at });
      }
    }
    for (const key of previous.keys()) if (!live.has(key)) previous.delete(key);
    return out;
  }

  // Several open tabs share one sample.
  return async function read() {
    if (now() - cache.at < 4000) return cache.value;
    pending ||= sample().then((value) => {
      cache = { at: now(), value };
      return value;
    }).finally(() => { pending = null; });
    return pending;
  };
}

module.exports = { createStats, durationSeconds, sizeBytes };
