/**
 * PAN-6029 (WI-5): scripts/postinstall.mjs writes each hook to a temp file
 * and renames it into ~/.overdeck/bin, so a hook that runs during an install
 * never reads a half-written script.
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = join(__dirname, '..', '..', '..');

let tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

type GitKind = 'dir' | 'none' | { head: string };

function makeCheckout(rootDir: string, gitKind: GitKind): void {
  mkdirSync(join(rootDir, 'scripts'), { recursive: true });
  copyFileSync(join(REPO_ROOT, 'scripts', 'postinstall.mjs'), join(rootDir, 'scripts', 'postinstall.mjs'));

  const hooksDir = join(rootDir, 'sync-sources', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(join(hooksDir, 'stop-hook'), '#!/bin/bash\necho stop\n');
  writeFileSync(join(hooksDir, 'pan-hook-lib.sh'), '#!/bin/bash\necho lib\n');

  if (gitKind === 'dir') {
    mkdirSync(join(rootDir, '.git'));
  } else if (gitKind !== 'none') {
    const gitDir = `${rootDir}-gitdir`;
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, 'HEAD'), `${gitKind.head}\n`);
    writeFileSync(join(rootDir, '.git'), `gitdir: ${gitDir}\n`);
    tempDirs.push(gitDir);
  }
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
      const result = spawnSync(process.execPath, [join(root, 'scripts', 'postinstall.mjs')], {
        encoding: 'utf-8',
        env: { ...process.env, HOME: home },
      });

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
});
