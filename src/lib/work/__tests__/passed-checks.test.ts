/** PAN-7390: a recorded pass counts for one command, tree and merge base, and for nothing unclear. Real git. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readCheckState, readPassedChecks, recordPassedChecks, type CheckState } from '../passed-checks.js';

const BASE = 'origin/main';
let root: string;
let dir: string;

const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const record = (): string => join(dir, '.overdeck', 'passed-checks.json');

function commit(file: string, content: string): void {
  writeFileSync(join(dir, file), content);
  git('add', '--', file);
  git('commit', '-q', '-m', file);
}

async function state(): Promise<CheckState> {
  const current = await readCheckState(dir, BASE);
  expect(current).not.toBeNull();
  return current!;
}

/** The commands the record says passed in the repository's state now. */
const passedNow = async (): Promise<string[]> => Object.keys(await readPassedChecks(dir, await state()));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'passed-checks-')));
  dir = join(root, 'repo');
  mkdirSync(join(dir, '.overdeck'), { recursive: true });
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.email', 'a@b'], ['user.name', 'n'], ['commit.gpgsign', 'false']] as const) git('config', key, value);
  commit('a.txt', 'a\n');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  commit('b.txt', 'b\n');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('passed checks', () => {
  it('returns a recorded pass for the same command, tree and merge base, and keeps earlier ones', async () => {
    await recordPassedChecks(dir, BASE, await state(), ['one']);
    await recordPassedChecks(dir, BASE, await state(), ['two']);

    const passed = await readPassedChecks(dir, await state());
    expect(Object.keys(passed)).toEqual(['one', 'two']);
    expect(passed['one']).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(readdirSync(join(dir, '.overdeck'))).toEqual(['passed-checks.json']);
  });

  it('counts for a new commit with the same tree, and not for another tree', async () => {
    await recordPassedChecks(dir, BASE, await state(), ['one']);
    git('commit', '-q', '--allow-empty', '-m', 'same tree');
    expect(await passedNow()).toEqual(['one']);
    commit('c.txt', 'c\n');
    expect(await passedNow()).toEqual([]);
    await recordPassedChecks(dir, BASE, await state(), ['two']);
    expect(await passedNow()).toEqual(['two']);
  });

  it('does not count for another merge base', async () => {
    await recordPassedChecks(dir, BASE, await state(), ['one']);
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(await passedNow()).toEqual([]);
  });

  it.each([['a changed file', 'a.txt'], ['an untracked file', 'new.txt'], ['another file in .overdeck', '.overdeck/x']])(
    'has no state with %s',
    async (_name, file) => {
      writeFileSync(join(dir, file), 'x\n');
      expect(await readCheckState(dir, BASE)).toBeNull();
    },
  );

  it('has no state without the base ref', async () => {
    expect(await readCheckState(dir, 'origin/nothing')).toBeNull();
  });

  it.each([['a commit', () => commit('c.txt', 'c\n')], ['an edit', () => writeFileSync(join(dir, 'a.txt'), 'x\n')]])(
    'records nothing after %s during the run',
    async (_name, change) => {
      const before = await state();
      change();
      await recordPassedChecks(dir, BASE, before, ['one']);
      expect(existsSync(record())).toBe(false);
    },
  );

  it('ignores a broken record or a time that is none, and replaces it', async () => {
    writeFileSync(record(), '{ not json');
    expect(await passedNow()).toEqual([]);
    writeFileSync(record(), JSON.stringify({ ...await state(), passed: { one: '\u001b[2J' } }));
    expect(await passedNow()).toEqual([]);
    await recordPassedChecks(dir, BASE, await state(), ['two']);
    expect(await passedNow()).toEqual(['two']);
  });

  it('neither reads nor writes through a symlinked .overdeck or record', async () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    const current = await state();
    const content = JSON.stringify({ ...current, passed: { one: new Date().toISOString() } });

    rmSync(join(dir, '.overdeck'), { recursive: true });
    symlinkSync(outside, join(dir, '.overdeck'));
    git('config', 'core.excludesFile', join(root, 'ignore'));
    writeFileSync(join(root, 'ignore'), '.overdeck\n');
    await recordPassedChecks(dir, BASE, await state(), ['one']);
    expect(readdirSync(outside)).toEqual([]);
    writeFileSync(join(outside, 'passed-checks.json'), content);
    expect(await readPassedChecks(dir, current)).toEqual({});

    rmSync(join(dir, '.overdeck'));
    mkdirSync(join(dir, '.overdeck'));
    symlinkSync(join(outside, 'passed-checks.json'), record());
    expect(await readPassedChecks(dir, current)).toEqual({});
  });

  it('creates no .overdeck folder', async () => {
    rmSync(join(dir, '.overdeck'), { recursive: true });
    await recordPassedChecks(dir, BASE, await state(), ['one']);
    expect(existsSync(join(dir, '.overdeck'))).toBe(false);
  });
});
