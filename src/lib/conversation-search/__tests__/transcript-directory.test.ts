import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CWD_HEAD_MAX_BYTES,
  createTranscriptDirectoryResolver,
  matchingCwdInHead,
  readMatchingCwd,
} from '../transcript-directory.js';

describe('createTranscriptDirectoryResolver (PAN-5930 WI-2)', () => {
  it('resolves a hyphenated project name via readHead, keyed by the encoded folder', async () => {
    const readHead = vi.fn().mockResolvedValue('/home/u/Projects/my-app');
    const resolver = createTranscriptDirectoryResolver({ readHead });
    const path = '/r/projects/-home-u-Projects-my-app/s.jsonl';

    expect(resolver.peek(path)).toBeUndefined();
    await resolver.resolve(path);

    expect(readHead).toHaveBeenCalledWith('/r/projects/-home-u-Projects-my-app/s.jsonl', '-home-u-Projects-my-app', CWD_HEAD_MAX_BYTES);
    expect(resolver.peek(path)).toBe('/home/u/Projects/my-app');
  });

  it('resolves a subagent path by reading its parent transcript; the parent then needs no read', async () => {
    const readHead = vi.fn().mockResolvedValue('/home/u/app');
    const resolver = createTranscriptDirectoryResolver({ readHead });
    const parentUuid = '11111111-1111-1111-1111-111111111111';
    const subagentPath = `/r/projects/-home-u-app/${parentUuid}/subagents/agent-1.jsonl`;
    const parentPath = `/r/projects/-home-u-app/${parentUuid}.jsonl`;

    await resolver.resolve(subagentPath);

    expect(readHead).toHaveBeenCalledWith(parentPath, '-home-u-app', CWD_HEAD_MAX_BYTES);
    expect(readHead).toHaveBeenCalledTimes(1);
    expect(resolver.needsResolve(parentPath)).toBe(false);
    expect(resolver.peek(parentPath)).toBe('/home/u/app');
  });

  it('retries once on the subagent file itself when the parent-target read rejects', async () => {
    const readHead = vi
      .fn()
      .mockRejectedValueOnce(new Error('ENOENT'))
      .mockResolvedValueOnce('/home/u/app');
    const resolver = createTranscriptDirectoryResolver({ readHead });
    const parentUuid = '22222222-2222-2222-2222-222222222222';
    const subagentPath = `/r/projects/-home-u-app/${parentUuid}/subagents/agent-1.jsonl`;
    const parentPath = `/r/projects/-home-u-app/${parentUuid}.jsonl`;

    await resolver.resolve(subagentPath);

    expect(readHead).toHaveBeenCalledTimes(2);
    expect(readHead).toHaveBeenNthCalledWith(1, parentPath, '-home-u-app', CWD_HEAD_MAX_BYTES);
    expect(readHead).toHaveBeenNthCalledWith(2, subagentPath, '-home-u-app', CWD_HEAD_MAX_BYTES);
    expect(resolver.peek(subagentPath)).toBe('/home/u/app');
  });

  it('a null readHead result leaves peek at the folder path, and needsResolve waits out the retry', async () => {
    let now = 0;
    const readHead = vi.fn().mockResolvedValue(null);
    const resolver = createTranscriptDirectoryResolver({ readHead, now: () => now });
    const path = '/r/projects/-home-u-app/s.jsonl';
    const folder = '/r/projects/-home-u-app';

    await resolver.resolve(path);

    expect(resolver.peek(path)).toBe(folder);
    expect(resolver.needsResolve(path)).toBe(false);

    now = 60_000;
    expect(resolver.needsResolve(path)).toBe(true);

    const other = '/r/projects/-home-u-app/other.jsonl';
    expect(resolver.needsResolve(other)).toBe(true);
  });

  it('a rejected readHead (non-subagent) leaves peek at the folder path and resolve does not reject', async () => {
    const readHead = vi.fn().mockRejectedValue(new Error('boom'));
    const resolver = createTranscriptDirectoryResolver({ readHead });
    const path = '/r/projects/-home-u-app/s.jsonl';

    await expect(resolver.resolve(path)).resolves.toBeUndefined();
    expect(resolver.peek(path)).toBe('/r/projects/-home-u-app');
  });

  it('a non-Claude path returns dirname from peek and false from needsResolve, with no readHead call', async () => {
    const readHead = vi.fn();
    const resolver = createTranscriptDirectoryResolver({ readHead });

    expect(resolver.peek('/x/a.jsonl')).toBe('/x');
    expect(resolver.needsResolve('/x/a.jsonl')).toBe(false);

    await resolver.resolve('/x/a.jsonl');
    expect(readHead).not.toHaveBeenCalled();
  });

  it('two concurrent resolve calls for one target call readHead once', async () => {
    let settle: ((value: string) => void) | undefined;
    const readHead = vi.fn().mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          settle = resolve;
        }),
    );
    const resolver = createTranscriptDirectoryResolver({ readHead });
    const path = '/r/projects/-home-u-app/s.jsonl';

    const first = resolver.resolve(path);
    const second = resolver.resolve(path);
    settle?.('/home/u/app');
    await Promise.all([first, second]);

    expect(readHead).toHaveBeenCalledTimes(1);
    expect(resolver.peek(path)).toBe('/home/u/app');
  });
});

describe('matchingCwdInHead (PAN-5930 WI-2)', () => {
  it('decodes a JSON-escaped cwd value', () => {
    const head = JSON.stringify({ cwd: 'C:\\work' });
    const enc = 'C--work';
    expect(matchingCwdInHead(head, enc)).toBe('C:\\work');
  });

  it('returns null when nothing matches', () => {
    expect(matchingCwdInHead('no cwd here', '-home-u-app')).toBeNull();
  });
});

describe('readMatchingCwd (PAN-5930 WI-2, real files)', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function makeProjectDir(): string {
    dir = mkdtempSync(join(tmpdir(), 'pan-5930-'));
    const projectDir = join(dir, 'projects', '-home-u-app');
    mkdirSync(projectDir, { recursive: true });
    return projectDir;
  }

  it('finds a cwd placed after the first 16 KiB chunk', async () => {
    const projectDir = makeProjectDir();
    const file = join(projectDir, 's.jsonl');
    const filler = `${'x'.repeat(20_000)}\n`;
    writeFileSync(file, filler + JSON.stringify({ cwd: '/home/u/app' }) + '\n');

    expect(await readMatchingCwd(file, '-home-u-app', CWD_HEAD_MAX_BYTES)).toBe('/home/u/app');
  });

  it('returns a cwd value that straddles the 16,384-byte chunk boundary whole', async () => {
    const projectDir = makeProjectDir();
    const file = join(projectDir, 's.jsonl');
    const marker = JSON.stringify({ cwd: '/home/u/app' });
    const padLength = 16_384 - 10;
    const padded = 'x'.repeat(padLength) + marker;
    writeFileSync(file, padded);

    expect(await readMatchingCwd(file, '-home-u-app', CWD_HEAD_MAX_BYTES)).toBe('/home/u/app');
  });

  it('returns the matching cwd when an earlier cwd does not match', async () => {
    const projectDir = makeProjectDir();
    const file = join(projectDir, 's.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({ cwd: '/home/u/other' })}\n${JSON.stringify({ cwd: '/home/u/app' })}\n`,
    );

    expect(await readMatchingCwd(file, '-home-u-app', CWD_HEAD_MAX_BYTES)).toBe('/home/u/app');
  });

  it('returns null when the matching cwd is past maxBytes', async () => {
    const projectDir = makeProjectDir();
    const file = join(projectDir, 's.jsonl');
    const filler = `${'x'.repeat(300_000)}\n`;
    writeFileSync(file, filler + JSON.stringify({ cwd: '/home/u/app' }) + '\n');

    expect(await readMatchingCwd(file, '-home-u-app', CWD_HEAD_MAX_BYTES)).toBeNull();
  });

  it('rejects for a missing file', async () => {
    const projectDir = makeProjectDir();
    const file = join(projectDir, 'missing.jsonl');

    await expect(readMatchingCwd(file, '-home-u-app', CWD_HEAD_MAX_BYTES)).rejects.toThrow();
  });
});
