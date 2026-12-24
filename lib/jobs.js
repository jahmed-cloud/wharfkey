'use strict';
// Long tasks (pulling, compose, saving images) with their output, so a page can follow along or come back later.

const crypto = require('node:crypto');

function createJobs({ keep = 30, maxLines = 3000 } = {}) {
  const jobs = new Map();

  function start(title, work, detail = {}) {
    const stop = new AbortController();
    const job = { id: crypto.randomUUID(), title, ...detail, status: 'running', startedAt: Date.now(), endedAt: 0, progress: null, first: 0, lines: [] };
    jobs.set(job.id, { job, stop });
    for (const [id, j] of jobs) if (jobs.size > keep && j.job.status !== 'running') jobs.delete(id);
    const log = (text) => {
      for (const line of String(text).split(/\r?\n/)) {
        if (!line.trim()) continue;
        job.lines.push(line.slice(0, 2000));
        if (job.lines.length > maxLines) {
          job.lines.shift();
          job.first += 1;
        }
      }
    };
    const progress = (value) => { job.progress = value === null ? null : Math.max(0, Math.min(1, value)); };
    job.finished = Promise.resolve().then(() => work({ log, progress, signal: stop.signal })).then(
      () => { job.status = 'done'; },
      (e) => {
        job.status = stop.signal.aborted ? 'cancelled' : 'failed';
        log(stop.signal.aborted ? 'Cancelled.' : e.message || String(e));
      },
    ).then(() => {
      job.endedAt = Date.now();
      job.progress = null;
    });
    return job;
  }

  const summary = ({ lines, finished, ...job }) => ({ ...job, last: lines[lines.length - 1] || '' });
  return {
    start,
    list: () => [...jobs.values()].map((j) => summary(j.job)).reverse(),
    // Lines after number "from", so a page only fetches what is new.
    read(id, from = 0) {
      const found = jobs.get(id);
      if (!found) return null;
      const { job } = found;
      return { ...summary(job), from: Math.max(from, job.first), next: job.first + job.lines.length, lines: job.lines.slice(Math.max(0, from - job.first)) };
    },
    cancel(id) {
      const found = jobs.get(id);
      if (found) found.stop.abort();
      return Boolean(found);
    },
    cancelAll() {
      for (const { stop, job } of jobs.values()) if (job.status === 'running') stop.abort();
    },
  };
}

module.exports = { createJobs };
