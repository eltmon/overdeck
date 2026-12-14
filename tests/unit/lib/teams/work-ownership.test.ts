import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetWorkOwnershipForTests,
  peekWorkOwnership,
  primeWorkOwnership,
  readProjectWorkOwnership,
  readWorkOwnership,
  updateWorkOwnership,
  workOwnershipPath,
  type WorkOwnershipRecord,
} from '../../../../src/lib/teams/work-ownership.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const originalOverdeckHome = process.env.OVERDECK_HOME;
let testHome: string;

const OPERATOR = { kind: 'operator' } as const;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function setOperator() {
  return updateWorkOwnership('alpha', 'PAN-1', () => ({ next: { owner: OPERATOR }, result: 'written' }));
}

describe('work ownership (PAN-6520 D-3 ownership store)', () => {
  beforeEach(() => {
    _resetWorkOwnershipForTests();
    vi.mocked(rename).mockClear();
    testHome = mkdtempSync(join(tmpdir(), 'overdeck-work-ownership-'));
    process.env.OVERDECK_HOME = testHome;
  });

  afterEach(() => {
    rmSync(testHome, { recursive: true, force: true });
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
  });

  it('reads null with no file; peek is undefined before prime and null after', async () => {
    expect(await readWorkOwnership('alpha', 'PAN-1')).toBeNull();
    expect(peekWorkOwnership('alpha', 'PAN-1')).toBeUndefined();
    await primeWorkOwnership();
    expect(peekWorkOwnership('alpha', 'PAN-1')).toBeNull();
  });

  it('sequential updates write revision 1 then 2 with mode 0600, and keys ignore issue-id case', async () => {
    expect(await setOperator()).toBe('written');
    expect(vi.mocked(rename)).toHaveBeenCalledTimes(1);
    const first = await readWorkOwnership('alpha', 'pan-1');
    expect(first).toEqual({ owner: OPERATOR, revision: 1, updatedAt: expect.stringMatching(ISO) });
    await setOperator();
    expect((await readWorkOwnership('alpha', 'PAN-1'))?.revision).toBe(2);
    expect(peekWorkOwnership('alpha', 'pan-1')?.revision).toBe(2);
    expect(JSON.parse(readFileSync(workOwnershipPath(), 'utf8'))).toEqual({
      v: 1,
      tasks: { 'alpha/PAN-1': { owner: OPERATOR, revision: 2, updatedAt: expect.stringMatching(ISO) } },
    });
    if (process.platform !== 'win32') expect(statSync(workOwnershipPath()).mode & 0o777).toBe(0o600);
  });

  it('two concurrent compare-and-set updates on revision 0 write exactly once', async () => {
    // A task without a record is at revision 0 (current is null), so the predicate reads `current?.revision ?? 0`.
    const decide = (current: WorkOwnershipRecord | null) =>
      (current?.revision ?? 0) === 0
        ? { next: { owner: { kind: 'member' as const, userId: 'user-a' } }, result: true }
        : { next: null, result: false };
    const results = await Promise.all([updateWorkOwnership('alpha', 'PAN-1', decide), updateWorkOwnership('alpha', 'PAN-1', decide)]);
    expect(results.sort()).toEqual([false, true]);
    expect(vi.mocked(rename)).toHaveBeenCalledTimes(1);
    expect((await readWorkOwnership('alpha', 'PAN-1'))?.revision).toBe(1);
  });

  it('a decide returning next: null changes neither the file bytes nor the cache', async () => {
    await setOperator();
    const before = readFileSync(workOwnershipPath(), 'utf8');
    const cached = peekWorkOwnership('alpha', 'PAN-1');
    const result = await updateWorkOwnership('alpha', 'PAN-1', () => ({ next: null, result: 'skipped' }));
    expect(result).toBe('skipped');
    expect(readFileSync(workOwnershipPath(), 'utf8')).toBe(before);
    expect(peekWorkOwnership('alpha', 'PAN-1')).toBe(cached);
    expect(vi.mocked(rename)).toHaveBeenCalledTimes(1);
  });

  it('a rename failure rejects and keeps the previous file and cache; the next update still succeeds', async () => {
    await setOperator();
    const before = readFileSync(workOwnershipPath(), 'utf8');
    const cached = peekWorkOwnership('alpha', 'PAN-1');
    vi.mocked(rename).mockRejectedValueOnce(new Error('disk full'));
    await expect(
      updateWorkOwnership('alpha', 'PAN-1', () => ({ next: { owner: null }, result: 'released' })),
    ).rejects.toThrow('disk full');
    expect(readFileSync(workOwnershipPath(), 'utf8')).toBe(before);
    expect(peekWorkOwnership('alpha', 'PAN-1')).toBe(cached);
    expect(readdirSync(testHome).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    await updateWorkOwnership('alpha', 'PAN-1', () => ({ next: { owner: null }, result: 'released' }));
    expect(await readWorkOwnership('alpha', 'PAN-1')).toEqual({ owner: null, revision: 2, updatedAt: expect.stringMatching(ISO) });
  });

  it('after prime, a corrupt read drops the cache and a later good read (file moved aside) restores it', async () => {
    await setOperator();
    await primeWorkOwnership();
    expect(peekWorkOwnership('alpha', 'PAN-1')?.owner).toEqual(OPERATOR);
    writeFileSync(workOwnershipPath(), '{ not json');
    await expect(readWorkOwnership('alpha', 'PAN-1')).rejects.toThrow(workOwnershipPath());
    expect(peekWorkOwnership('alpha', 'PAN-1')).toBeUndefined();
    rmSync(workOwnershipPath());
    expect(await readWorkOwnership('alpha', 'PAN-1')).toBeNull();
    expect(peekWorkOwnership('alpha', 'PAN-1')).toBeNull();
  });

  it('readProjectWorkOwnership returns one project\'s records by issue id from one read', async () => {
    await setOperator();
    await updateWorkOwnership('beta', 'BET-1', () => ({ next: { owner: null }, result: undefined }));
    expect(Object.keys(await readProjectWorkOwnership('alpha'))).toEqual(['PAN-1']);
    expect(await readProjectWorkOwnership('gamma')).toEqual({});
  });

  it('a corrupt file rejects reads, updates and prime with an Error naming the path and is left unchanged', async () => {
    writeFileSync(workOwnershipPath(), '{ not json');
    await expect(readWorkOwnership('alpha', 'PAN-1')).rejects.toThrow(workOwnershipPath());
    await expect(setOperator()).rejects.toThrow(workOwnershipPath());
    await expect(primeWorkOwnership()).rejects.toThrow(workOwnershipPath());
    expect(peekWorkOwnership('alpha', 'PAN-1')).toBeUndefined();
    expect(readFileSync(workOwnershipPath(), 'utf8')).toBe('{ not json');

    writeFileSync(workOwnershipPath(), JSON.stringify({ v: 1, tasks: { 'alpha/PAN-1': { owner: null, revision: -1, updatedAt: 'x' } } }));
    await expect(readWorkOwnership('alpha', 'PAN-1')).rejects.toThrow(/unexpected shape/);
    writeFileSync(workOwnershipPath(), JSON.stringify({ v: 1, tasks: { 'alpha/PAN-1': { owner: { kind: 'member', userId: '' }, revision: 1, updatedAt: 'x' } } }));
    await expect(readWorkOwnership('alpha', 'PAN-1')).rejects.toThrow(workOwnershipPath());
  });
});
