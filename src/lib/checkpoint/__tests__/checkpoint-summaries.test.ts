/**
 * PAN-6151: `readCheckpointSummaries` rebuilds an agent's retained turn
 * summaries with two git spawns (one `for-each-ref`, one `diff-tree --stdin`)
 * instead of six per checkpoint. Real repos pin the `<to> <from>` order, the
 * retained window, SHA-256 ids and parity with `diffCheckpointFiles`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Effect } from 'effect';
import { execFileSync, type ChildProcess } from 'child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtemp, rename, rm, unlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { captureCheckpoint, diffCheckpointFiles, readCheckpointSummaries } from '../checkpoint-manager.js';

const AGENT = 'agent-sum';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf-8' });
}

async function initRepo(repo: string, ...initArgs: string[]): Promise<void> {
  git(repo, 'init', '-q', '-b', 'main', ...initArgs);
  await writeFile(join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
}

const capture = (repo: string, turnId: string) => Effect.runPromise(captureCheckpoint(repo, AGENT, turnId));

describe('readCheckpointSummaries', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'pan-6151-summaries-'));
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('diffs each checkpoint against its predecessor, from -> to (ac1)', async () => {
    await initRepo(repo);
    await capture(repo, 't1');
    await writeFile(join(repo, 'n.txt'), 'new\n');
    await capture(repo, 't2');
    await unlink(join(repo, 'n.txt'));
    await capture(repo, 't3');

    const summaries = await readCheckpointSummaries(repo, AGENT, 200);

    expect(summaries.map((s) => [s.turnId, s.checkpointTurnCount])).toEqual([['t1', 1], ['t2', 2], ['t3', 3]]);
    expect(summaries[0]?.files).toEqual([]);
    expect(summaries[1]?.files).toEqual([{ path: 'n.txt', kind: 'A', additions: 1, deletions: 0 }]);
    expect(summaries[2]?.files).toEqual([{ path: 'n.txt', kind: 'D', additions: 0, deletions: 1 }]);
  });

  it('keeps the newest maxRetained with absolute turn counts (ac2)', async () => {
    await initRepo(repo);
    for (let turn = 1; turn <= 5; turn += 1) {
      await writeFile(join(repo, `f${turn}.txt`), `${turn}\n`);
      await capture(repo, `t${turn}`);
    }

    const summaries = await readCheckpointSummaries(repo, AGENT, 2);

    expect(summaries.map((s) => [s.turnId, s.checkpointTurnCount])).toEqual([['t4', 4], ['t5', 5]]);
    expect(summaries[0]?.files).toEqual([{ path: 'f4.txt', kind: 'A', additions: 1, deletions: 0 }]);
    expect(summaries[1]?.files).toEqual([{ path: 'f5.txt', kind: 'A', additions: 1, deletions: 0 }]);
  });

  it('reads SHA-256 object ids (ac3)', async () => {
    await initRepo(repo, '--object-format=sha256');
    await capture(repo, 't1');
    await writeFile(join(repo, 'added.txt'), 'x\n');
    await capture(repo, 't2');

    const summaries = await readCheckpointSummaries(repo, AGENT, 200);

    expect(summaries).toHaveLength(2);
    expect(summaries[1]?.files).toEqual([{ path: 'added.txt', kind: 'A', additions: 1, deletions: 0 }]);
  });

  it('matches diffCheckpointFiles for a rename and carries the committer date (ac4)', async () => {
    await initRepo(repo);
    await writeFile(join(repo, 'old.txt'), 'one\ntwo\nthree\nfour\n');
    await capture(repo, 't1');
    await rename(join(repo, 'old.txt'), join(repo, 'new.txt'));
    await capture(repo, 't2');

    const summaries = await readCheckpointSummaries(repo, AGENT, 200);
    const expected = await Effect.runPromise(diffCheckpointFiles(repo, AGENT, 't1', 't2'));

    expect(expected.map((file) => file.path)).toEqual(['old.txt => new.txt']);
    expect(summaries[1]?.files).toEqual(expected);
    for (const summary of summaries) {
      const sha = git(repo, 'rev-parse', `refs/pan/turn/${AGENT}/${summary.turnId}`).trim();
      expect(summary.completedAt).toBe(git(repo, 'log', '-1', '--format=%cI', sha).trim());
    }
  });

  it('spawns git exactly twice for ten checkpoints (ac5)', async () => {
    await initRepo(repo);
    for (let turn = 10; turn < 20; turn += 1) {
      await writeFile(join(repo, `f${turn}.txt`), `${turn}\n`);
      await capture(repo, `t${turn}`);
    }

    const spawned: Array<readonly string[]> = [];
    const onSpawn = (message: unknown): void => {
      const child = (message as { process: ChildProcess }).process;
      // `spawnargs` is set one microtask after the publish.
      queueMicrotask(() => { spawned.push(child.spawnargs); });
    };
    subscribe('child_process', onSpawn);
    let summaries;
    try {
      summaries = await readCheckpointSummaries(repo, AGENT, 200);
    } finally {
      unsubscribe('child_process', onSpawn);
    }

    expect(summaries).toHaveLength(10);
    const gitSpawns = spawned.filter((args) => args[0] === 'git');
    expect(gitSpawns).toHaveLength(2);
    expect(gitSpawns.map((args) => args[1])).toEqual(['for-each-ref', 'diff-tree']);
  });
});

describe('diffCheckpointFiles (PAN-5972)', () => {
  let repo: string;
  let starts = 0;
  const count = (): void => { starts += 1; };

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'pan-5972-diff-'));
    await initRepo(repo);
    await capture(repo, 't1');
    await writeFile(join(repo, 'n.txt'), 'new\n');
    await capture(repo, 't2');
    starts = 0;
    subscribe('child_process', count);
  });
  afterEach(async () => {
    unsubscribe('child_process', count);
    await rm(repo, { recursive: true, force: true });
  });

  const diff = (options = {}) => Effect.runPromise(diffCheckpointFiles(repo, AGENT, 't1', 't2', options));

  it('starts three gits for a new pair and one after that, and sees a checkpoint taken again', async () => {
    const added = [{ path: 'n.txt', kind: 'A', additions: 1, deletions: 0 }];
    const first = await diff();
    expect(first).toEqual(added);
    expect(starts).toBe(3);
    first.length = 0; // a caller that changes its answer does not change the next one
    expect(await diff()).toEqual(added);
    expect(starts).toBe(4);

    await writeFile(join(repo, 'n.txt'), 'new\nmore\n');
    await capture(repo, 't2');
    expect(await diff()).toEqual([{ ...added[0], additions: 2 }]);
  });

  it('keeps answers with other options apart, and names a missing checkpoint', async () => {
    await diff();
    const before = starts;
    await diff({ ignoreWhitespace: true });
    expect(starts - before).toBe(3);
    await expect(Effect.runPromise(diffCheckpointFiles(repo, AGENT, 't1', 't9'))).rejects.toThrow(/t9\(null\)/);
  });
});
