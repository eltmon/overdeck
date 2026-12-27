/**
 * PAN-7371: the delivery metrics read the git log and a spec only when they
 * changed. Real git on a temporary repository, counted through the runner.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultGit, mergeCommitsSince, type GitRunner } from '../../../../lib/cloister/factory-release-git.js';
import { createMergeCommitReader, specStamp } from '../delivery-source-reuse.js';

const execFileAsync = promisify(execFile);
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const HOUR = 3_600_000;

let repo: string;
let ran: string[];

const git = async (args: string[], at = T0): Promise<void> => {
  await execFileAsync('git', args, {
    cwd: repo,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_AUTHOR_DATE: `@${at / 1000} +0000`,
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com', GIT_COMMITTER_DATE: `@${at / 1000} +0000`,
      GIT_CONFIG_NOSYSTEM: '1', HOME: tmpdir(),
    },
  });
};
const commit = (subject: string, at: number) => git(['commit', '--allow-empty', '--no-verify', '-q', '-m', subject], at);

const counting: GitRunner = (args, cwd, timeoutMs) => {
  ran.push(args[0]!);
  return defaultGit(args, cwd, timeoutMs);
};
const logs = () => ran.filter((command) => command === 'log').length;
const ids = (commits: Array<{ issueId: string }>) => commits.map((entry) => entry.issueId);

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'pan-7371-reuse-'));
  ran = [];
  await git(['init', '-q', '-b', 'main', repo]);
  await commit('PAN-1: one', T0);
  await commit('PAN-2: two', T0 + HOUR);
  await commit('PAN-3: three', T0 + 2 * HOUR);
});

afterEach(() => rm(repo, { recursive: true, force: true }));

describe('createMergeCommitReader', () => {
  it('runs no second log while the tip is the same, and answers from the asked start on', async () => {
    const read = createMergeCommitReader(counting);
    expect(ids(await read(repo, 'main', T0))).toEqual(['PAN-3', 'PAN-2', 'PAN-1']);
    const after = logs();
    for (const since of [T0, T0 + 1, T0 + 999, T0 + 1000, T0 + HOUR, T0 + 2 * HOUR + 1000]) {
      expect(await read(repo, 'main', since)).toEqual(await mergeCommitsSince(repo, 'main', since));
    }
    expect(logs()).toBe(after);
  });

  it('reads again for a start before the kept one', async () => {
    const read = createMergeCommitReader(counting);
    expect(ids(await read(repo, 'main', T0 + HOUR))).toEqual(['PAN-3', 'PAN-2']);
    const after = logs();
    expect(ids(await read(repo, 'main', T0))).toEqual(['PAN-3', 'PAN-2', 'PAN-1']);
    expect(logs()).toBeGreaterThan(after);
  });

  it('reads again after a new commit and after the branch was rewritten', async () => {
    const read = createMergeCommitReader(counting);
    await read(repo, 'main', T0);
    await commit('PAN-4: four', T0 + 3 * HOUR);
    expect(ids(await read(repo, 'main', T0))).toEqual(['PAN-4', 'PAN-3', 'PAN-2', 'PAN-1']);
    await git(['reset', '-q', '--hard', 'HEAD~3']);
    await commit('PAN-5: five', T0 + 4 * HOUR);
    expect(ids(await read(repo, 'main', T0))).toEqual(['PAN-5', 'PAN-1']);
  });

  it('prefers origin/<base>, and keeps the local branch apart from it', async () => {
    await git(['update-ref', 'refs/remotes/origin/main', 'HEAD~1']);
    const read = createMergeCommitReader(counting);
    for (let round = 0; round < 2; round += 1) {
      expect(ids(await read(repo, 'main', T0))).toEqual(['PAN-2', 'PAN-1']);
      expect(ids(await read(repo, 'refs/heads/main', T0))).toEqual(['PAN-3', 'PAN-2', 'PAN-1']);
    }
  });

  it('reads the log as before and keeps nothing when git gives no tip', async () => {
    const noTip: GitRunner = (args, cwd, timeoutMs) =>
      args[0] === 'rev-parse' ? Promise.resolve({ stdout: '', code: -1 }) : counting(args, cwd, timeoutMs);
    const read = createMergeCommitReader(noTip);
    await read(repo, 'main', T0);
    const after = logs();
    expect(ids(await read(repo, 'main', T0))).toEqual(['PAN-3', 'PAN-2', 'PAN-1']);
    expect(logs()).toBe(2 * after);
  });

  it('keeps the history of the tip it asked for when the branch moves before the log', async () => {
    let moved = false;
    const movesBeforeLog: GitRunner = async (args, cwd, timeoutMs) => {
      if (args[0] === 'log' && !moved) {
        moved = true;
        await commit('PAN-4: four', T0 + 3 * HOUR);
      }
      return counting(args, cwd, timeoutMs);
    };
    const read = createMergeCommitReader(movesBeforeLog);
    expect(ids(await read(repo, 'main', T0))).toEqual(['PAN-3', 'PAN-2', 'PAN-1']);
    await git(['reset', '-q', '--hard', 'HEAD~1']);
    expect(ids(await read(repo, 'main', T0))).toEqual(['PAN-3', 'PAN-2', 'PAN-1']);
  });

  it('reads a shallow clone each time, and all merges after it is made whole', async () => {
    const clone = join(repo, 'clone');
    await git(['clone', '-q', '--depth', '1', pathToFileURL(repo).href, clone]);
    const read = createMergeCommitReader(counting);
    for (let round = 0; round < 2; round += 1) {
      const before = logs();
      expect(ids(await read(clone, 'main', T0))).toEqual(['PAN-3']);
      expect(logs()).toBeGreaterThan(before);
    }
    await git(['-C', clone, 'fetch', '-q', '--unshallow']);
    expect(ids(await read(clone, 'main', T0))).toEqual(['PAN-3', 'PAN-2', 'PAN-1']);
    const after = logs();
    expect(ids(await read(clone, 'main', T0))).toEqual(['PAN-3', 'PAN-2', 'PAN-1']);
    expect(logs()).toBe(after);
  });

  it('fails like mergeCommitsSince for an unknown branch and a base that starts with a dash', async () => {
    const read = createMergeCommitReader(counting);
    await expect(read(repo, 'nope', T0)).rejects.toThrow('git log failed');
    ran = [];
    await expect(read(repo, '--all', T0)).rejects.toThrow('unsafe base branch');
    expect(ran).toEqual([]);
  });
});

describe('specStamp', () => {
  it('changes with the modification time and with the size, and is null without the file', async () => {
    const path = join(repo, 'spec.json');
    await writeFile(path, '{}');
    await utimes(path, 1_000, 1_000);
    const first = await specStamp(path);
    expect(first).toBe('1000000:2');
    expect(await specStamp(path)).toBe(first);
    await utimes(path, 1_001, 1_001);
    expect(await specStamp(path)).toBe('1001000:2');
    await writeFile(path, '{ }');
    await utimes(path, 1_001, 1_001);
    expect(await specStamp(path)).toBe('1001000:3');
    expect(await specStamp(join(repo, 'missing.json'))).toBeNull();
  });
});
