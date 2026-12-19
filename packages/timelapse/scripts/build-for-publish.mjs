#!/usr/bin/env node
/**
 * Publish build of @overdeck/timelapse (PAN-6672 D5-D8, FR-5, FR-6, NFR-1,
 * NFR-2). Run from the package folder: `npm run build:publish`, the
 * package's prepublishOnly, and the root `build:timelapse-package` (with
 * --skip-build, after the root build already ran build:timelapse). Node
 * built-ins only.
 *
 * 1. Unless --skip-build, bundles with tsdown into dist/.
 * 2. Checks that dist/*.js imports no undeclared package (lint-dist-externals).
 * 3. Checks the tarball size budget and required file list with `npm pack --dry-run`.
 * 4. Checks that the bin prints the package version.
 * 5. Unless --skip-build, packs the real tarball and runs the extracted CLI
 *    once against a hermetic one-commit git repo (D7).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkTimelapsePackSize, findMissingPackFiles } from './package-policy.mjs';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageDir, '..', '..');
const { version } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
const skipBuild = process.argv.includes('--skip-build');

function fail(message) {
  console.error(`[timelapse build] ${message}`);
  process.exit(1);
}

// npm is npm.cmd on Windows, which only a shell can run (as in apps/desktop/scripts/build-for-publish.mjs).
const isWindows = process.platform === 'win32';
const npmCmd = isWindows ? 'npm.cmd' : 'npm';

function run(command, args, opts = {}) {
  const result = spawnSync(command, args, {
    cwd: opts.cwd ?? packageDir,
    encoding: 'utf8',
    stdio: opts.capture ? 'pipe' : 'inherit',
    shell: opts.shell === true,
    env: opts.env,
  });
  if (result.error) fail(`${command} ${args.join(' ')}: ${result.error.message}`);
  if (result.status !== 0) {
    if (opts.capture) process.stderr.write(result.stderr ?? '');
    fail(`${command} ${args.join(' ')} exited with ${result.status}`);
  }
  return result.stdout ?? '';
}

/**
 * Packs the real tarball, extracts it, builds a one-commit temporary git
 * repo, and runs the extracted CLI against it (D7). Removes every temporary
 * folder in a finally block.
 */
function runPackedCliSmoke() {
  const tmp = mkdtempSync(join(tmpdir(), 'timelapse-publish-'));
  try {
    const packDir = join(tmp, 'pack');
    const extractDir = join(tmp, 'extract');
    const repoDir = join(tmp, 'repo');
    const siteDir = join(tmp, 'site');
    mkdirSync(packDir, { recursive: true });
    mkdirSync(extractDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    // npm publish --dry-run (which runs prepublishOnly) sets npm_config_dry_run
    // in this process's env; without deleting it the nested `npm pack` below
    // would also run dry and print no real tarball.
    const packEnv = { ...process.env };
    delete packEnv.npm_config_dry_run;
    const packOutput = run(npmCmd, ['pack', '--ignore-scripts', '--pack-destination', packDir], {
      capture: true,
      shell: isWindows,
      env: packEnv,
    });
    const tgzName = packOutput.trim().split('\n').pop()?.trim();
    if (!tgzName) fail('npm pack did not print a tarball name.');

    // Relative arguments with cwd=tmp: GNU tar on Windows can read a `C:` path as a remote host.
    run('tar', ['-xzf', join('pack', tgzName), '-C', 'extract'], { cwd: tmp });

    const gitEnv = { ...process.env };
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete gitEnv[name];
    Object.assign(gitEnv, {
      GIT_CONFIG_GLOBAL: isWindows ? 'NUL' : '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Timelapse Publish Smoke',
      GIT_AUTHOR_EMAIL: 'smoke@example.invalid',
      GIT_COMMITTER_NAME: 'Timelapse Publish Smoke',
      GIT_COMMITTER_EMAIL: 'smoke@example.invalid',
    });
    const git = (...args) => run('git', ['-C', repoDir, '-c', 'commit.gpgsign=false', ...args], { env: gitEnv, capture: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repoDir, 'README.md'), '# timelapse publish smoke\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');

    const cliEntry = join(extractDir, 'package', 'bin', 'overdeck-timelapse.mjs');
    run(process.execPath, [cliEntry, 'build', repoDir, '--out', siteDir]);

    for (const name of ['timelapse.json', 'index.html']) {
      const path = join(siteDir, name);
      if (!existsSync(path) || statSync(path).size === 0) {
        fail(`The packed CLI did not write a non-empty ${name}.`);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (!skipBuild) {
  run(join(packageDir, 'node_modules', '.bin', 'tsdown'), []);
}
if (!existsSync(join(packageDir, 'dist', 'cli.js'))) {
  fail('Run `npm run build:timelapse` first.');
}

run(process.execPath, [join(repoRoot, 'scripts', 'lint-dist-externals.mjs'), '--root', packageDir]);

const packJson = run(npmCmd, ['pack', '--dry-run', '--json', '--ignore-scripts'], { capture: true, shell: isWindows });
const [entry] = JSON.parse(packJson);
const sizeCheck = checkTimelapsePackSize(entry ?? {});
console.log(`[timelapse build] ${sizeCheck.message}`);
if (!sizeCheck.ok) fail('The tarball is over its size budget (D8).');

const missing = findMissingPackFiles(entry ?? {});
if (missing.length > 0) fail(`The tarball is missing required files: ${missing.join(', ')}`);

const printed = run(process.execPath, [join(packageDir, 'bin', 'overdeck-timelapse.mjs'), '--version'], { capture: true }).trim();
if (printed !== version) fail(`overdeck-timelapse --version printed "${printed}", expected "${version}".`);

if (!skipBuild) {
  runPackedCliSmoke();
}

console.log(`[timelapse build] @overdeck/timelapse ${version} ready.`);
