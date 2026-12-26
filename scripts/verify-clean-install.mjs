#!/usr/bin/env node
// verify-clean-install.mjs: install a published @overdeck/core version like a
// new user does, and check that it starts.
//
//   node scripts/verify-clean-install.mjs X.Y.Z
//
// npx runs with an empty cache and an empty global prefix, so an install that
// is already on this machine cannot hide a broken package. That downloads about
// 2.2 GB. The folder is removed when the check ends, also after a failure or
// Ctrl+C (PAN-7178: the old hand-typed recipe left one behind on every release).
//
// Exit 0: `--version` printed X.Y.Z. Exit 1: it did not. Exit 2: wrong usage.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';

const version = process.argv[2] ?? '';
if (process.argv.length !== 3 || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error('usage: node scripts/verify-clean-install.mjs X.Y.Z');
  process.exit(2);
}

// Before the folder and the install exist: a signal that comes first would end the check and leave both behind.
let child;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    try {
      if (child?.pid) process.kill(-child.pid, 'SIGKILL');
    } catch { /* it has already ended */ }
    process.exit(128 + constants.signals[signal]);
  });
}

const folder = mkdtempSync(join(tmpdir(), 'overdeck-clean-install-'));
process.on('exit', () => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));

// Its own process group, so that stopping the check also stops what npx started.
child = spawn('npx', ['--yes', '--cache', join(folder, 'cache'), `@overdeck/core@${version}`, '--version'], {
  cwd: folder,
  env: { ...process.env, npm_config_prefix: join(folder, 'prefix') },
  stdio: ['ignore', 'pipe', 'inherit'],
  detached: true,
});

let output = '';
child.stdout.on('data', (chunk) => { output += chunk; });
child.on('error', (error) => {
  console.error(`✖ could not start npx: ${error.message}`);
  process.exit(1);
});
child.on('close', (code) => {
  const printed = output.trim();
  if (code === 0 && printed.split('\n').at(-1) === version) {
    console.log(`✓ a clean install of @overdeck/core@${version} starts and prints ${version}`);
    process.exit(0);
  }
  console.error(`✖ a clean install of @overdeck/core@${version} exited ${code} and printed "${printed}"`);
  process.exit(1);
});
