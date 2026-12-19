import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTargetReader,
  findStaleProjectTargets,
  formatRemoveTargetCommand,
  targetDirectoryExists,
  type StaleProjectTarget,
} from '../../../../src/lib/workspaces/stale-targets.js';
import type { ProjectTargetRow } from '../../../../src/lib/workspaces/types.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'overdeck-stale-targets-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function targetRow(path: string, isPrimary = false): ProjectTargetRow {
  return { projectId: 'proj', path, isPrimary, createdAt: 0, lastUsedAt: 0 };
}

describe('targetDirectoryExists', () => {
  it('returns true for an existing directory', () => {
    const dir = createTempDir();
    expect(targetDirectoryExists(dir)).toBe(true);
  });

  it('returns false for a missing path', () => {
    const dir = createTempDir();
    expect(targetDirectoryExists(join(dir, 'does-not-exist'))).toBe(false);
  });

  it('returns false for a regular file', () => {
    const dir = createTempDir();
    const filePath = join(dir, 'file.txt');
    writeFileSync(filePath, 'hello');
    expect(targetDirectoryExists(filePath)).toBe(false);
  });

  it('returns false for a path under a regular file (ENOTDIR)', () => {
    const dir = createTempDir();
    const filePath = join(dir, 'file.txt');
    writeFileSync(filePath, 'hello');
    expect(targetDirectoryExists(join(filePath, 'subpath'))).toBe(false);
  });
});

describe('findStaleProjectTargets', () => {
  it('returns only targets whose exists() is false, preserving projectKey, path and isPrimary', () => {
    const rows: Record<string, ProjectTargetRow[]> = {
      a: [targetRow('/a/live', true), targetRow('/a/stale', false)],
      b: [targetRow('/b/stale', true)],
    };
    const result = findStaleProjectTargets(['a', 'b'], {
      listTargets: (key) => rows[key] ?? [],
      exists: (path) => !path.includes('stale'),
    });

    expect(result).toEqual<StaleProjectTarget[]>([
      { projectKey: 'a', path: '/a/stale', isPrimary: false },
      { projectKey: 'b', path: '/b/stale', isPrimary: true },
    ]);
  });

  it('returns [] when all targets exist', () => {
    const rows: Record<string, ProjectTargetRow[]> = {
      a: [targetRow('/a/live')],
    };
    const result = findStaleProjectTargets(['a'], {
      listTargets: (key) => rows[key] ?? [],
      exists: () => true,
    });

    expect(result).toEqual([]);
  });
});

describe('formatRemoveTargetCommand', () => {
  it('formats a plain path with no quoting', () => {
    expect(formatRemoveTargetCommand('repo', '/plain/path', false)).toBe(
      'pan project remove-target repo --path /plain/path',
    );
  });

  it('single-quotes a path with special characters, escaping embedded quotes', () => {
    expect(formatRemoveTargetCommand('repo', "/a b/it's", false)).toBe(
      "pan project remove-target repo --path '/a b/it'\\''s'",
    );
  });

  it('appends --primary for a primary row', () => {
    expect(formatRemoveTargetCommand('repo', '/plain/path', true)).toBe(
      'pan project remove-target repo --path /plain/path --primary',
    );
  });
});

describe('createTargetReader', () => {
  it('returns [] and records the error after listTargets throws, without retrying it', () => {
    let calls = 0;
    const listTargets = () => {
      calls += 1;
      throw new Error('db locked');
    };
    const reader = createTargetReader(listTargets);

    expect(reader.read('proj')).toEqual([]);
    expect(reader.read('proj')).toEqual([]);
    expect(reader.error()).toBe('db locked');
    expect(calls).toBe(1);
  });

  it('returns rows and a null error when listTargets succeeds', () => {
    const rows = [targetRow('/a')];
    const reader = createTargetReader(() => rows);

    expect(reader.read('proj')).toBe(rows);
    expect(reader.error()).toBeNull();
  });
});
