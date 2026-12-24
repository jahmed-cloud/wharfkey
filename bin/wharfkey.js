#!/usr/bin/env node
// Starts the program made for this system. Wharfkey itself is in that program, not here.
'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const windows = process.platform === 'win32';
// Windows on ARM runs the normal Windows program.
const system = `${process.platform}-${windows ? 'x64' : process.arch}`;
const program = path.join(__dirname, '..', 'programs', system, windows ? 'wharfkey.exe' : 'wharfkey');

if (fs.existsSync(program)) {
  const { status, error } = spawnSync(program, process.argv.slice(2), { stdio: 'inherit' });
  if (error) console.error(`Wharfkey could not be started: ${error.message}`);
  process.exitCode = status ?? 1;
} else {
  console.error(`There is no ready-made Wharfkey for ${system}. The older version needs only Node.js: npm install -g https://github.com/jahmed-cloud/wharfkey/archive/refs/tags/v1.0.2.tar.gz`);
  process.exitCode = 1;
}
