#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LICENSES, writeLicenses, wrongCopies } from './bundled-packages.mjs';

// PAN-1659: build:docs-index is a heavy, repo-wide artifact (downloads the
// gte-small embedding model, ~250-550% CPU per run, and 429s under HF rate
// limiting). It indexes the docs — unrelated to whether an individual issue's
// code is correct — yet ran on every `npm run build`, including per-issue CI.
// Three concurrent per-issue builds once spiked the host to load 132/24 cores
// and caused false verification failures. It is OPT-OUT: still built by default
// (so publish/release via prepublishOnly + build-for-publish.mjs keep shipping a
// fresh index), but skippable via SKIP_DOCS_INDEX=1 in per-issue CI/verification.
// PAN-6079: build:scripts writes the hook bundles to dist/hooks/ (gitignored).
// It runs after build:cli because the root tsdown config cleans dist/.
const HOOK_BUNDLES = ['record-cost-event.js', 'gh-issue-trailer-hook.js', 'semgrep-edit-hook.js'];
// PAN-7199: CI's `dist` job, which most jobs wait for, leaves the frontend's
// type check (over a minute) to `build (22)`. Its `npm run typecheck` checks the
// same tsconfig, and `clean-install` still runs the whole build.
const tasks = [
  'build:scripts',
  process.env.SKIP_FRONTEND_TYPECHECK === '1' ? 'build:dashboard:frontend:bundle' : 'build:dashboard:frontend',
  'build:dashboard:server:bundle',
  // PAN-6403: the standalone wiki viewer page (dist/okf-viewer).
  'build:okf-viewer',
];
if (process.env.SKIP_DOCS_INDEX !== '1') {
  tasks.unshift('build:docs-index');
} else {
  console.log('[build-post-cli] SKIP_DOCS_INDEX=1 — skipping build:docs-index (PAN-1659)');
}

const children = new Map();
let shuttingDown = false;

function runTask(script) {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', script], {
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    children.set(script, child);

    child.on('error', (error) => {
      children.delete(script);
      reject(error);
    });

    child.on('exit', (code, signal) => {
      children.delete(script);
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${script} failed${signal ? ` with signal ${signal}` : ` with exit code ${code}`}`));
    });
  });
}

function stopChildren() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children.values()) child.kill('SIGTERM');
}

process.on('SIGINT', () => {
  stopChildren();
  process.exit(130);
});
process.on('SIGTERM', () => {
  stopChildren();
  process.exit(143);
});

try {
  await Promise.all(tasks.map(runTask));
  // PAN-6079 (FR-19): every build path (CI, pan reload, release, prepublishOnly)
  // runs npm run build, so a missing bundle here would ship without the cost hook.
  const missingBundles = HOOK_BUNDLES.filter((name) => !existsSync(join('dist', 'hooks', name)));
  if (missingBundles.length > 0) {
    for (const name of missingBundles) console.error(`[build-post-cli] dist/hooks/${name} missing after build:scripts (PAN-6079)`);
    process.exit(1);
  }
  // PAN-3209: the last step of the build, once every bundle is on disk. Fails
  // the build if any emitted dist chunk imports a package that package.json
  // does not declare as a runtime dependency — the state that shipped a
  // `dist/` importing an undeclared `posthog-node` and crashed `npx
  // @overdeck/core` with ERR_MODULE_NOT_FOUND.
  await runTask('lint:dist-externals');
  // PAN-7824: what is built in is known only now. Each of the two bundles has one effect, and the licence texts ship.
  const wrong = wrongCopies('dist');
  if (wrong.length > 0) throw new Error(`[build-post-cli] ${wrong.join('\n')}`);
  console.log(`[build-post-cli] dist/${LICENSES}: ${writeLicenses(fileURLToPath(new URL('..', import.meta.url)), 'dist')} packages`);
  // PAN-6403: bundle @overdeck/okf, check that it has no undeclared imports and
  // that its tarball is within budget, on every build and not first at release.
  await runTask('build:okf-package');
  // PAN-6672: check @overdeck/timelapse the same way. The root build already
  // ran build:timelapse, so --skip-build only runs the checks.
  await runTask('build:timelapse-package');
  // PAN-6949: build @overdeck/xbrief, check its tarball and run the packed CLI.
  await runTask('build:xbrief-package');
} catch (error) {
  stopChildren();
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
