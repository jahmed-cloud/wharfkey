// Runs before "npm pack" and "npm publish": the package is useless without its programs, which GitHub builds.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { version } = require('../package.json');

const root = path.join(__dirname, '..');
const problems = ['win32-x64/wharfkey.exe', 'linux-x64/wharfkey', 'linux-arm64/wharfkey', 'darwin-arm64/wharfkey', 'darwin-x64/wharfkey']
  .filter((file) => !fs.existsSync(path.join(root, 'programs', file))).map((file) => `programs/${file} is missing`);
if (!fs.readFileSync(path.join(root, 'Cargo.toml'), 'utf8').includes(`\nversion = "${version}"\n`)) problems.push('Cargo.toml has another version than package.json');
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
}
