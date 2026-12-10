#!/usr/bin/env node
/**
 * Publish build of @overdeck/okf (PAN-6403 D2, D3, NFR-3). Run from the package
 * folder: `npm run build:publish`, the package's prepublishOnly, and every root
 * `npm run build` through build:okf-package. Node built-ins only.
 *
 * 1. Requires the viewer page at <repo>/dist/okf-viewer (npm run build:okf-viewer).
 * 2. Bundles the CLI with tsdown into dist/cli.js.
 * 3. Copies the viewer page to web-dist/.
 * 4. Checks that dist/ imports no undeclared package (lint-dist-externals).
 * 5. Checks the tarball size budget with `npm pack --dry-run`.
 * 6. Checks that the bin prints the package version.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkOkfPackSize } from './package-policy.mjs';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageDir, '..', '..');
const viewerDir = join(repoRoot, 'dist', 'okf-viewer');
const webDist = join(packageDir, 'web-dist');
const { version } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));

function fail(message) {
  console.error(`[okf build] ${message}`);
  process.exit(1);
}

// npm is npm.cmd on Windows, which only a shell can run (as in apps/desktop/scripts/build-for-publish.mjs).
const isWindows = process.platform === 'win32';
const npmCmd = isWindows ? 'npm.cmd' : 'npm';

function run(command, args, opts = {}) {
  const result = spawnSync(command, args, {
    cwd: packageDir,
    encoding: 'utf8',
    stdio: opts.capture ? 'pipe' : 'inherit',
    shell: opts.shell === true,
  });
  if (result.error) fail(`${command} ${args.join(' ')}: ${result.error.message}`);
  if (result.status !== 0) {
    if (opts.capture) process.stderr.write(result.stderr ?? '');
    fail(`${command} ${args.join(' ')} exited with ${result.status}`);
  }
  return result.stdout ?? '';
}

if (!existsSync(join(viewerDir, 'index.html'))) {
  fail('Run `npm run build:okf-viewer` at the repo root first.');
}

run(join(packageDir, 'node_modules', '.bin', 'tsdown'), []);

rmSync(webDist, { recursive: true, force: true });
cpSync(viewerDir, webDist, { recursive: true });

run(process.execPath, [join(repoRoot, 'scripts', 'lint-dist-externals.mjs'), '--root', packageDir]);

const packJson = run(npmCmd, ['pack', '--dry-run', '--json', '--ignore-scripts'], { capture: true, shell: isWindows });
const [entry] = JSON.parse(packJson);
const sizeCheck = checkOkfPackSize(entry ?? {});
console.log(`[okf build] ${sizeCheck.message}`);
if (!sizeCheck.ok) fail('The tarball is over its size budget (NFR-3).');

const printed = run(process.execPath, [join(packageDir, 'bin', 'overdeck-okf.mjs'), '--version'], { capture: true }).trim();
if (printed !== version) fail(`overdeck-okf --version printed "${printed}", expected "${version}".`);
console.log(`[okf build] @overdeck/okf ${version} ready.`);
