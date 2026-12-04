import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { copyFileAtomicSync } from '../../../src/lib/atomic-copy.js';

function readAllFromFd(fd: number): string {
  const buf = Buffer.alloc(4096);
  const bytesRead = readSync(fd, buf, 0, buf.length, 0);
  return buf.subarray(0, bytesRead).toString('utf-8');
}

describe('copyFileAtomicSync (PAN-6029)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'overdeck-atomic-copy-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates a missing target with the source bytes and the given mode', () => {
    const source = join(dir, 'source.sh');
    const target = join(dir, 'target.sh');
    writeFileSync(source, '#!/bin/sh\necho hi\n');

    copyFileAtomicSync(source, target, 0o755);

    expect(readFileSync(target, 'utf-8')).toBe('#!/bin/sh\necho hi\n');
    expect(statSync(target).mode & 0o777).toBe(0o755);
    expect(readdirSync(dir).some((name) => name.includes('.tmp-'))).toBe(false);
  });

  it('lets a held fd keep reading the old bytes while the path sees the new file', () => {
    const source = join(dir, 'source.sh');
    const target = join(dir, 'target.sh');
    writeFileSync(source, 'new contents');
    writeFileSync(target, 'old contents');

    const oldInode = statSync(target).ino;
    const fd = openSync(target, 'r');
    try {
      copyFileAtomicSync(source, target, 0o755);

      expect(readAllFromFd(fd)).toBe('old contents');
      expect(readFileSync(target, 'utf-8')).toBe('new contents');
      expect(statSync(target).ino).not.toBe(oldInode);
      expect(readdirSync(dir).some((name) => name.includes('.tmp-'))).toBe(false);
    } finally {
      closeSync(fd);
    }
  });

  it('throws and preserves the existing target when the source is missing', () => {
    const source = join(dir, 'does-not-exist.sh');
    const target = join(dir, 'target.sh');
    writeFileSync(target, 'old contents');

    expect(() => copyFileAtomicSync(source, target, 0o755)).toThrow();

    expect(readFileSync(target, 'utf-8')).toBe('old contents');
    expect(readdirSync(dir).some((name) => name.includes('.tmp-'))).toBe(false);
  });
});
