/** PAN-5972: a turn snapshot of an unchanged folder commits the last tree again. Real git. */
import { execFileSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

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
