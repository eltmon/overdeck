#!/usr/bin/env node
/**
 * Postinstall script for Overdeck
 *
 * Automatically syncs hooks after npm install/upgrade if Overdeck
 * has been initialized (bin dir exists). The hook *scripts* this writes
 * sync only from the primary checkout, a linked worktree on `main`, a
 * `pan reload` generation, or an installed package — never from a
 * feature workspace or other unmerged worktree, whose hook scripts would
 * otherwise replace the shared ones every session on the host runs
 * (PAN-6029). That guard covers only which hook scripts land in
 * ~/.overdeck/bin: this file itself still runs unsandboxed from any
 * branch at the verification gate's `bun install` — sandboxing
 * install-time code is tracked in #6004.
 */

import { existsSync, readdirSync, copyFileSync, chmodSync, mkdirSync, accessSync, constants, renameSync, rmSync, statSync, lstatSync, readFileSync } from 'fs';
import { join, dirname, basename, resolve } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = dirname(__dirname);
const BIN_DIR = join(homedir(), '.overdeck', 'bin');
// PAN-1201: hook scripts live under sync-sources/hooks/, not scripts/.
const HOOKS_SOURCE_DIR = join(PACKAGE_ROOT, 'sync-sources', 'hooks');

// PAN-2630: a source checkout (one with src/ — npm packages never ship it)
// has no npm-managed bin link for `pan`, unlike an `npm install -g` install.
// Hint the fix once, up front, rather than leaving the operator to discover
// `pan: command not found` on their own.
function hintMissingPan() {
  if (!existsSync(join(PACKAGE_ROOT, 'src'))) return;

  const pathEnv = process.env.PATH ?? '';
  const onPath = pathEnv.split(':').some(segment => {
    if (!segment) return false;
    try {
      const candidate = join(segment, 'pan');
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (onPath) return;

  console.log(
    'Overdeck: pan is not on your PATH. After npm run build, run npm link in this checkout, ' +
    'or node dist/cli/index.js install, which adds pan to your shell PATH.',
  );
}

// PAN-6029: true when `root` has a `workspaces/feature-<anything>` segment
// pair anywhere in its path (by design, so a polyrepo sub-checkout nested
// inside a feature workspace also skips). Splitting on path segments
// (rather than a plain regex) only changes one thing: `\` is accepted as a
// separator too, so this still matches on Windows. It can still over-skip
// — treat an unrelated checkout as a feature workspace — if that checkout
// happens to sit under a directory literally named `workspaces/feature-*`
// for some other reason; over-skipping only means postinstall leaves
// ~/.overdeck/bin unchanged, never that it installs when it shouldn't. The
// `.git`-branch check below (rows 5-7) is the second, general-purpose net.
function isUnderFeatureWorkspace(root) {
  const segments = root.split(/[/\\]+/).filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i] === 'workspaces' && segments[i + 1].startsWith('feature-')) {
      return true;
    }
  }
  return false;
}

// PAN-6029: classify `root` (PACKAGE_ROOT) to decide whether postinstall may
// write the shared hook bin. Returns null to install, or the skip reason
// text otherwise. Reads only `.git` metadata via `fs` — never spawns `git`.
// Evaluated in order; the first matching row wins.
function sharedHooksSkipReason(root) {
  if (isUnderFeatureWorkspace(root)) {
    return 'this checkout is an Overdeck feature workspace';
  }

  const gitPath = join(root, '.git');
  // lstat (not existsSync, which follows symlinks) so a dangling `.git`
  // symlink is recognized as an existing-but-unreadable entry rather than
  // a genuinely absent one that would wrongly classify as an installed
  // package (CodeRabbit).
  try {
    lstatSync(gitPath);
  } catch {
    return null; // installed package: no .git entry at all
  }

  let gitStat;
  try {
    gitStat = statSync(gitPath); // follows symlinks; throws on a dangling one
  } catch {
    return 'its git metadata could not be read';
  }
  if (gitStat.isDirectory()) return null; // primary checkout

  // Same pattern as DEPLOYMENT_GENERATION_DIR_RE in src/lib/paths.ts; this
  // script cannot import it.
  if (/^\.pan-reload-generation-[a-z]$/.test(basename(root))) return null;

  let gitFileContent;
  try {
    gitFileContent = readFileSync(gitPath, 'utf-8');
  } catch {
    return 'its git metadata could not be read';
  }

  const pointerMatch = gitFileContent.trim().match(/^gitdir:\s*(.+)$/);
  if (!pointerMatch) return 'its git metadata could not be read';

  const gitDir = resolve(root, pointerMatch[1].trim());
  let head;
  try {
    head = readFileSync(join(gitDir, 'HEAD'), 'utf-8').trim();
  } catch {
    return 'its git metadata could not be read';
  }

  if (head === 'ref: refs/heads/main') return null; // linked worktree on main

  const branchMatch = head.match(/^ref: refs\/heads\/(.+)$/);
  if (branchMatch) {
    return `this checkout is a linked worktree on branch ${branchMatch[1]}`;
  }
  return 'this checkout is a linked worktree on a detached HEAD';
}

function syncHooksIfInitialized() {
  if (!existsSync(join(homedir(), '.overdeck'))) {
    console.log('Overdeck not initialized yet. Run `pan init` to set up.');
    return;
  }

  const skipReason = sharedHooksSkipReason(PACKAGE_ROOT);
  if (skipReason) {
    console.log(
      `Overdeck: left ~/.overdeck/bin unchanged (${skipReason}); only the primary checkout, ` +
      'a linked worktree on main, a pan reload generation, or an installed package installs shared hooks.',
    );
    return;
  }

  // Ensure bin directory exists
  mkdirSync(BIN_DIR, { recursive: true });

  // Copy the hook programs that need no build (files without extension) to
  // ~/.overdeck/bin/. TypeScript sources and the subdirs are skipped. This only copies:
  // `pan sync` and each launch move the settings and delete old hooks (PAN-8130).
  if (!existsSync(HOOKS_SOURCE_DIR)) return;
  const scripts = readdirSync(HOOKS_SOURCE_DIR, { withFileTypes: true })
    .filter(d => d.isFile() && !d.name.startsWith('.'))
    .filter(d => !d.name.includes('.'))
    .map(d => join(HOOKS_SOURCE_DIR, d.name));

  // PAN-7828: an update of the package alone brings the hook bundles, also after a version that lacked them. A checkout
  // never does this: its dist can be older than what `pan sync` or `pan reload` wrote.
  const bundlesDir = join(PACKAGE_ROOT, 'dist', 'hooks');
  if (!existsSync(join(PACKAGE_ROOT, '.git')) && existsSync(bundlesDir)) {
    scripts.push(...readdirSync(bundlesDir).filter(name => /\.c?js$/.test(name)).map(name => join(bundlesDir, name)));
  }

  let synced = 0;
  for (const source of scripts) {
    const script = basename(source);
    const target = join(BIN_DIR, script);
    // PAN-6029: write beside the target, then rename over it, so a hook that
    // runs during an install never reads a half-written script. Same steps as
    // copyFileAtomicSync in src/lib/atomic-copy.ts, which this script cannot
    // import (it runs before any build).
    const tmp = join(BIN_DIR, `.${script}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      copyFileSync(source, tmp);
      chmodSync(tmp, 0o755);
      renameSync(tmp, target);
      synced++;
    } catch (e) {
      rmSync(tmp, { force: true });
      // Ignore errors, hooks are non-critical
    }
  }

  if (synced > 0) {
    console.log(`✓ Synced ${synced} hooks to ~/.overdeck/bin/`);
  }
}

hintMissingPan();
syncHooksIfInitialized();

// Suggest running full sync
console.log('Run `pan sync` to sync skills and commands to AI tools.');
