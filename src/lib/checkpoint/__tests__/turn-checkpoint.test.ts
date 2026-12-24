/** PAN-5972: a turn snapshot of an unchanged folder commits the last tree again. Real git. */
import { execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import { BACKGROUND_CHILDREN_MAX, backgroundExecFile, backgroundExecLoad } from '../../background-exec.js';
import { captureTurnSnapshot, resetTurnSnapshotState } from '../../conversations/turn-snapshots.js';
import { startSpawnHelper, stopSpawnHelper } from '../../spawn-helper/client.js';
import { captureTurnCheckpoint } from '../checkpoint-manager.js';

let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tree = (id: string) => git('rev-parse', `refs/pan/turn/conv-1/${id}^{tree}`);

/** Takes the checkpoint and tells how many processes it started. */
async function capture(id: string): Promise<number> {
  let starts = 0;
  const count = (): void => { starts += 1; };
  subscribe('child_process', count);
  try {
    await Effect.runPromise(captureTurnCheckpoint(repo, 'conv-1', id));
  } finally {
    unsubscribe('child_process', count);
  }
  return starts;
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5972-turn-')));
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  writeFileSync(join(repo, 'new.txt'), 'untracked\n');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(repo, { recursive: true, force: true });
});

it('takes 3 gits while nothing changed, with its own commit, and a full capture after an edit', async () => {
  const full = await capture('te-1');
  expect(full).toBeGreaterThan(8);
  expect(await capture('tb-2')).toBe(3);
  expect(tree('tb-2')).toBe(tree('te-1'));
  expect(git('log', '-1', '--format=%an %s', 'refs/pan/turn/conv-1/tb-2')).toBe('Overdeck pan checkpoint turnId=tb-2');

  writeFileSync(join(repo, 'a.txt'), 'two\n');
  expect(await capture('te-3')).toBe(full);
  expect(git('show', 'refs/pan/turn/conv-1/te-3:a.txt')).toBe('two');
  expect(git('show', 'refs/pan/turn/conv-1/te-3:new.txt')).toBe('untracked');
});

it('captures in full when the last checkpoint was pruned', async () => {
  const full = await capture('te-1');
  const before = tree('te-1');
  git('update-ref', '-d', 'refs/pan/turn/conv-1/te-1');
  expect(await capture('tb-2')).toBe(full + 1);
  expect(tree('tb-2')).toBe(before);
});

it('takes the begin snapshot a message waits for while the background limit is full', async () => {
  resetTurnSnapshotState();
  const release = join(repo, '..', `${basename(repo)}-release`);
  const conv = { tmuxSession: 'conv-1', cwd: repo };
  const background = Array.from({ length: BACKGROUND_CHILDREN_MAX + 4 }, () =>
    backgroundExecFile('sh', ['-c', `while [ ! -e "$0" ]; do sleep 0.05; done`, release]));
  try {
    await eventually(() => expect(backgroundExecLoad()).toEqual({ running: BACKGROUND_CHILDREN_MAX, waiting: 4 }));
    const first = await captureTurnSnapshot(conv, 'begin');
    const unchanged = await captureTurnSnapshot(conv, 'begin');
    expect(backgroundExecLoad()).toEqual({ running: BACKGROUND_CHILDREN_MAX, waiting: 4 }); // nothing ended or joined
    expect(first).not.toBeNull();
    expect(tree(unchanged!)).toBe(tree(first!));
  } finally {
    writeFileSync(release, '');
    await Promise.all(background);
    rmSync(release);
  }
});

it('writes no ref once its caller stopped waiting', async () => {
  const temp = join(repo, '.git', 'pan-temp');
  mkdirSync(temp);
  vi.stubEnv('TMPDIR', temp);
  const abort = new AbortController();
  const waiting = Effect.runPromise(captureTurnCheckpoint(repo, 'conv-1', 'tb-1'), { signal: abort.signal }).catch(() => 'stopped');
  await eventually(() => expect(readdirSync(temp)).toHaveLength(1)); // the capture has begun
  abort.abort();
  expect(await waiting).toBe('stopped');
  await eventually(() => expect(readdirSync(temp)).toHaveLength(0)); // and has ended
  expect(git('for-each-ref', 'refs/pan/turn')).toBe('');
});

it('does not commit again a tree that holds an edit undone after the capture', async () => {
  const during = (message: unknown): void => {
    const child = (message as { process: ChildProcess }).process;
    queueMicrotask(() => { if (child.spawnargs?.includes('read-tree')) writeFileSync(join(repo, 'a.txt'), 'during\n'); });
  };
  subscribe('child_process', during);
  try {
    await Effect.runPromise(captureTurnCheckpoint(repo, 'conv-1', 'te-1'));
  } finally {
    unsubscribe('child_process', during);
  }
  expect(git('show', 'refs/pan/turn/conv-1/te-1:a.txt')).toBe('during');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  await capture('tb-2');
  expect(git('show', 'refs/pan/turn/conv-1/tb-2:a.txt')).toBe('one');
});

it('records the same tree when the spawn helper runs the reads, and starts only the writes itself (PAN-7253)', async () => {
  const full = await capture('te-1');
  const before = tree('te-1');
  startSpawnHelper();
  try {
    writeFileSync(join(repo, 'a.txt'), 'two\n');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, 'new.txt'), 'untracked\n'); // the same content, a later time: a full capture
    const own = await capture('tb-2');
    expect(own).toBeLessThan(full);
    expect(own).toBe(6); // read-tree, add, rm, write-tree, commit-tree, update-ref
    expect(tree('tb-2')).toBe(before);
  } finally {
    stopSpawnHelper();
  }
});
