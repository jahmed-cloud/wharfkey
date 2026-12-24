'use strict';
// Images stored as files on this PC, so they can be kept, moved or loaded without internet.

const fs = require('node:fs/promises');
const path = require('node:path');

const FILE = /^[A-Za-z0-9][A-Za-z0-9._@-]*\.tar(\.gz)?$/;

function createArchives({ dir }) {
  return {
    dir,
    async list() {
      const names = (await fs.readdir(dir).catch(() => [])).filter((n) => FILE.test(n));
      const files = await Promise.all(names.map(async (name) => {
        const s = await fs.stat(path.join(dir, name)).catch(() => null);
        return s && { name, size: s.size, storedAt: Math.floor(s.mtimeMs / 1000) };
      }));
      return files.filter(Boolean).sort((a, b) => b.storedAt - a.storedAt);
    },
    // docker.io/library/redis:7 -> docker.io_library_redis_7.tar
    async pathFor(image) {
      await fs.mkdir(dir, { recursive: true });
      return path.join(dir, `${image.replace(/^sha256:/, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '').slice(0, 180)}.tar`);
    },
    find(name) {
      if (typeof name !== 'string' || !FILE.test(name)) throw Object.assign(new Error('That file name is not valid'), { status: 400 });
      return path.join(dir, name);
    },
    remove(name) {
      return fs.rm(this.find(name));
    },
  };
}

module.exports = { createArchives };
