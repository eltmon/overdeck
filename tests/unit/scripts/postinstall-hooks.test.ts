/**
 * PAN-6029: scripts/postinstall.mjs writes each hook to a temp file and
 * renames it into ~/.overdeck/bin (WI-5), and only does so from the primary
 * checkout, a linked worktree on `main`, a `pan reload` generation, or an
 * installed package — never from a feature workspace or other unmerged
 * worktree (WI-6, the D5 classification table).
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = join(__dirname, '..', '..', '..');
const SKIP_LINE_SUFFIX =
  '; only the primary checkout, a linked worktree on main, a pan reload generation, or an installed package installs shared hooks.';

let tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

type GitKind = 'dir' | 'none' | { head: string } | { raw: string };

function makeCheckout(rootDir: string, gitKind: GitKind): void {
  mkdirSync(join(rootDir, 'scripts'), { recursive: true });
  copyFileSync(join(REPO_ROOT, 'scripts', 'postinstall.mjs'), join(rootDir, 'scripts', 'postinstall.mjs'));

  const hooksDir = join(rootDir, 'sync-sources', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(join(hooksDir, 'stop-hook'), '#!/bin/bash\necho stop\n');
  writeFileSync(join(hooksDir, 'pan-hook-lib.sh'), '#!/bin/bash\necho lib\n');

  if (gitKind === 'dir') {
    mkdirSync(join(rootDir, '.git'));
  } else if (gitKind === 'none') {
    // nothing — no .git entry at all (installed package)
  } else if ('raw' in gitKind) {
    writeFileSync(join(rootDir, '.git'), gitKind.raw);
  } else {
    const gitDir = `${rootDir}-gitdir`;
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, 'HEAD'), `${gitKind.head}\n`);
    writeFileSync(join(rootDir, '.git'), `gitdir: ${gitDir}\n`);
    tempDirs.push(gitDir);
  }
}

function runPostinstall(root: string, home: string) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'postinstall.mjs')], {
    encoding: 'utf-8',
    // USERPROFILE too: on Windows, os.homedir() reads USERPROFILE, not HOME.
    // Without it a Windows test run resolves BIN_DIR to the developer's real
    // ~/.overdeck/bin and replaces stop-hook/pan-hook-lib.sh there (CodeRabbit).
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
}

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe('postinstall.mjs — atomic hook writes', () => {
  it('replaces an existing hook binary atomically: a held fd keeps the old bytes', () => {
    const root = makeTempDir('pan-postinstall-checkout-');
    makeCheckout(root, 'dir');

    const home = makeTempDir('pan-postinstall-home-');
    const binDir = join(home, '.overdeck', 'bin');
    mkdirSync(binDir, { recursive: true });
    const targetPath = join(binDir, 'stop-hook');
    writeFileSync(targetPath, 'sentinel-old-bytes');
    const oldInode = statSync(targetPath).ino;
    const fd = openSync(targetPath, 'r');

    try {
      const result = runPostinstall(root, home);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Synced 2 hooks');

      const buf = Buffer.alloc(4096);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      expect(buf.subarray(0, bytesRead).toString('utf-8')).toBe('sentinel-old-bytes');
      expect(readFileSync(targetPath, 'utf-8')).toBe('#!/bin/bash\necho stop\n');
      expect(statSync(targetPath).ino).not.toBe(oldInode);
      expect(statSync(targetPath).mode & 0o777).toBe(0o755);
      expect(readdirSync(binDir).some((name) => name.includes('.tmp-'))).toBe(false);
    } finally {
      closeSync(fd);
    }
  });

  it('imports no child_process module', () => {
    const source = readFileSync(join(REPO_ROOT, 'scripts', 'postinstall.mjs'), 'utf-8');
    expect(source).not.toContain('child_process');
  });
});

describe('postinstall.mjs — checkout classification (D5)', () => {
  function expectSkip(root: string, gitKind: GitKind, reason: string): void {
    makeCheckout(root, gitKind);

    const home = makeTempDir('pan-postinstall-home-');
    mkdirSync(join(home, '.overdeck'), { recursive: true });
    const binDir = join(home, '.overdeck', 'bin');
    mkdirSync(binDir, { recursive: true });
    const stopHookPath = join(binDir, 'stop-hook');
    writeFileSync(stopHookPath, 'sentinel-old-bytes');
    const oldInode = statSync(stopHookPath).ino;

    const result = runPostinstall(root, home);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Overdeck: left ~/.overdeck/bin unchanged (${reason})${SKIP_LINE_SUFFIX}`);
    expect(readFileSync(stopHookPath, 'utf-8')).toBe('sentinel-old-bytes');
    expect(statSync(stopHookPath).ino).toBe(oldInode);
    expect(existsSync(join(binDir, 'pan-hook-lib.sh'))).toBe(false);
  }

  it('skips a feature workspace', () => {
    const base = makeTempDir('pan-postinstall-root-');
    const root = join(base, 'workspaces', 'feature-x');
    expectSkip(root, 'dir', 'this checkout is an Overdeck feature workspace');
  });

  it('skips a linked worktree on a feature branch', () => {
    const root = makeTempDir('pan-postinstall-wt-feature-');
    expectSkip(root, { head: 'ref: refs/heads/feature/pan-1' }, 'this checkout is a linked worktree on branch feature/pan-1');
  });

  it('skips a linked worktree with a detached SHA HEAD', () => {
    const root = makeTempDir('pan-postinstall-wt-detached-');
    expectSkip(root, { head: '8e11d6157cd7adbf4d8d701625634138168fc8d1' }, 'this checkout is a linked worktree on a detached HEAD');
  });

  it('skips when .git metadata cannot be read', () => {
    const root = makeTempDir('pan-postinstall-wt-badgit-');
    expectSkip(root, { raw: 'not a pointer' }, 'its git metadata could not be read');
  });

  it('skips a dangling .git symlink instead of treating it as an installed package (CodeRabbit)', () => {
    // existsSync follows symlinks and would report "missing" for a dangling
    // one, wrongly matching the no-.git-at-all installed-package case.
    const root = makeTempDir('pan-postinstall-wt-dangling-');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    copyFileSync(join(REPO_ROOT, 'scripts', 'postinstall.mjs'), join(root, 'scripts', 'postinstall.mjs'));
    const hooksDir = join(root, 'sync-sources', 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, 'stop-hook'), '#!/bin/bash\necho stop\n');
    writeFileSync(join(hooksDir, 'pan-hook-lib.sh'), '#!/bin/bash\necho lib\n');
    symlinkSync(join(root, 'does-not-exist'), join(root, '.git'));

    const home = makeTempDir('pan-postinstall-home-');
    mkdirSync(join(home, '.overdeck'), { recursive: true });
    const binDir = join(home, '.overdeck', 'bin');
    mkdirSync(binDir, { recursive: true });
    const stopHookPath = join(binDir, 'stop-hook');
    writeFileSync(stopHookPath, 'sentinel-old-bytes');
    const oldInode = statSync(stopHookPath).ino;

    const result = runPostinstall(root, home);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Overdeck: left ~/.overdeck/bin unchanged (its git metadata could not be read)${SKIP_LINE_SUFFIX}`);
    expect(readFileSync(stopHookPath, 'utf-8')).toBe('sentinel-old-bytes');
    expect(statSync(stopHookPath).ino).toBe(oldInode);
    expect(existsSync(join(binDir, 'pan-hook-lib.sh'))).toBe(false);
  });

  it('leaves ~/.overdeck/bin absent when skipped and bin did not exist beforehand', () => {
    const base = makeTempDir('pan-postinstall-root-');
    const root = join(base, 'workspaces', 'feature-y');
    makeCheckout(root, 'dir');

    const home = makeTempDir('pan-postinstall-home-');
    mkdirSync(join(home, '.overdeck'), { recursive: true });
    const binDir = join(home, '.overdeck', 'bin');

    const result = runPostinstall(root, home);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('this checkout is an Overdeck feature workspace');
    expect(existsSync(binDir)).toBe(false);
  });

  function expectInstall(root: string, gitKind: GitKind): void {
    makeCheckout(root, gitKind);

    const home = makeTempDir('pan-postinstall-home-');
    mkdirSync(join(home, '.overdeck'), { recursive: true });

    const result = runPostinstall(root, home);

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('left ~/.overdeck/bin unchanged');
    expect(readFileSync(join(home, '.overdeck', 'bin', 'stop-hook'), 'utf-8')).toBe('#!/bin/bash\necho stop\n');
  }

  it('installs from the primary checkout', () => {
    const base = makeTempDir('pan-postinstall-root-');
    expectInstall(join(base, 'primary'), 'dir');
  });

  it('installs from a plain clone under workspaces/ with no feature- prefix', () => {
    const base = makeTempDir('pan-postinstall-root-');
    expectInstall(join(base, 'workspaces', 'overdeck'), 'dir');
  });

  it('installs from a pan reload generation', () => {
    const base = makeTempDir('pan-postinstall-root-');
    const root = join(base, 'deployments', '.pan-reload-generation-a');
    expectInstall(root, { head: '7eaeba5d615aa64c7ff2a57d43fbbc4ad2a9a311' });
  });

  it('installs from a linked worktree on main', () => {
    const base = makeTempDir('pan-postinstall-root-');
    expectInstall(join(base, 'wt-main'), { head: 'ref: refs/heads/main' });
  });

  it('installs from an installed package (no .git at all)', () => {
    const base = makeTempDir('pan-postinstall-root-');
    expectInstall(join(base, 'pkg'), 'none');
  });
});
