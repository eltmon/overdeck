#!/usr/bin/env node
/**
 * Publish build of @overdeck/xbrief (PAN-6949), run by the root build, `npm run
 * build:publish` and prepublishOnly. Node built-ins only.
 *
 * 1. Bundles the shared viewer into dist/ with Bun.
 * 2. Checks that dist/*.js imports no undeclared package.
 * 3. Checks the tarball's size budget and required files.
 * 4. Packs the real tarball and, in a temporary folder outside the repository,
 *    runs `view` and `edit` on a file with spaces in its name.
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { checkXbriefPackSize, findMissingPackFiles } from './package-policy.mjs';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageDir, '..', '..');
const { version } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
const isWindows = process.platform === 'win32';
const npmCmd = isWindows ? 'npm.cmd' : 'npm';

function run(command, args, { cwd = packageDir, capture = false, shell = false, env } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit', shell, env });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (capture) process.stderr.write(result.stderr ?? '');
    throw new Error(command + ' ' + args.join(' ') + ' exited with ' + result.status);
  }
  return result.stdout ?? '';
}

/** Start the packed CLI, read its document, and check whether it accepts a write. */
async function checkMode(cli, cwd, mode, file) {
  const child = spawn(process.execPath, [cli, mode, file, '--no-open'], { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((done) => child.once('close', done));
  try {
    const url = await new Promise((done, fail) => {
      createInterface({ input: child.stdout }).once('line', done);
      child.once('error', fail);
      child.once('exit', (code) => fail(new Error('xbrief ' + mode + ' exited with ' + code)));
    });
    for (const asset of ['', 'app.js', 'style.css', 'Geist.woff2']) {
      const response = await fetch(url + asset);
      if (!response.ok) throw new Error(mode + ' did not serve ' + (asset || 'index.html'));
    }
    const { source, editable, revision } = await (await fetch(url + 'document')).json();
    if (source !== readFileSync(join(cwd, file), 'utf8') || editable !== (mode === 'edit'))
      throw new Error(mode + ' served the wrong document');
    const save = await fetch(url + 'document', {
      method: 'PUT',
      headers: { origin: new URL(url).origin, 'content-type': 'application/json', 'if-match': revision },
      body: source,
    });
    if (save.status !== (mode === 'edit' ? 200 : 405)) throw new Error(mode + ' answered a save with ' + save.status);
  } finally {
    child.kill();
    // Windows cannot remove the folder while a process still runs in it.
    await exited;
  }
}

run('bun', ['build.mjs']);
run(process.execPath, [join(repoRoot, 'scripts', 'lint-dist-externals.mjs'), '--root', packageDir]);

const [entry] = JSON.parse(
  run(npmCmd, ['pack', '--dry-run', '--json', '--ignore-scripts'], { capture: true, shell: isWindows }),
);
const size = checkXbriefPackSize(entry);
console.log('[xbrief build] ' + size.message);
if (!size.ok) throw new Error('The tarball is over its size budget.');
const missing = findMissingPackFiles(entry);
if (missing.length) throw new Error('The tarball is missing ' + missing.join(', '));

const tmp = mkdtempSync(join(tmpdir(), 'xbrief-publish-'));
try {
  // `npm publish --dry-run` sets this for its scripts, and the nested pack would then write nothing.
  const env = { ...process.env };
  delete env.npm_config_dry_run;
  const packed = run(npmCmd, ['pack', '--ignore-scripts', '--pack-destination', tmp], { capture: true, shell: isWindows, env });
  run('tar', ['-xzf', packed.trim().split('\n').pop().trim()], { cwd: tmp });
  const cli = join('package', 'bin', 'xbrief.mjs');
  const printed = run(process.execPath, [cli, '--version'], { cwd: tmp, capture: true }).trim();
  if (printed !== version) throw new Error('xbrief --version printed ' + printed);
  const file = 'A plan with spaces.xbrief.json';
  copyFileSync(join(repoRoot, 'docs/design/mockups/xbrief/source/all.xbrief.json'), join(tmp, file));
  for (const mode of ['view', 'edit']) await checkMode(cli, tmp, mode, file);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log('[xbrief build] @overdeck/xbrief ' + version + ' ready.');
