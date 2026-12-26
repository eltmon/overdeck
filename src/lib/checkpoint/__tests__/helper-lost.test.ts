/** PAN-7387: a checkpoint starts its gits in the spawn helper, and is whole even when the helper dies during one. Real git. */
import { execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { Duration, Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import { spawnHelperPid, startSpawnHelper, stopSpawnHelper } from '../../spawn-helper/client.js';
import { captureCheckpoint, captureTurnCheckpoint, pruneCheckpointRefsForAgents } from '../checkpoint-manager.js';

let dir: string;
let repo: string;
let direct: string[];
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tree = (id: string) => git('rev-parse', `refs/pan/turn/conv-1/${id}^{tree}`);
const capture = (id: string) => Effect.runPromise(captureTurnCheckpoint(repo, 'conv-1', id));
const onDirect = (message: unknown): void => {
  const child = (message as { process: ChildProcess }).process;
  queueMicrotask(() => { if (basename(child.spawnfile) === 'git') direct.push(child.spawnargs.slice(1).join(' ')); });
};

/** The writes of a capture, in order. */
const STEPS = ['--reset', 'add', '--force-remove', 'write-tree', 'commit-tree', 'update-ref'];

/**
 * Puts a `git` first in PATH that logs `<temporary index>|<arguments>` for each start. The first time its arguments
 * hold `killAt`, it waits for the file `go`, kills the process that started it, and then does its work all the same.
 */
function gitThatKillsItsHelper(killAt: string): { runs: () => Array<{ index: string; args: string[] }>; reached: string; go: string } {
  const [bin, log, reached, go] = ['bin', 'log', 'reached', 'go'].map((name) => join(dir, name)) as [string, string, string, string];
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  mkdirSync(bin);
  writeFileSync(log, '');
  writeFileSync(join(bin, 'git'), `#!/bin/sh
echo "\${GIT_INDEX_FILE##*/}|$*" >> '${log}'
case " $* " in *" ${killAt} "*)
  if mkdir '${reached}' 2>/dev/null; then
    while [ ! -e '${go}' ]; do sleep 0.02; done
    kill -9 $PPID
  fi;;
esac
exec '${real}' "$@"
`);
  chmodSync(join(bin, 'git'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  const runs = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => {
    const [index = '', args = ''] = line.split('|');
    return { index, args: args.split(' ') };
  });
  return { runs, reached, go };
}

beforeEach(async () => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7387-')));
  repo = join(dir, 'repo');
  mkdirSync(join(repo, '.pan'), { recursive: true });
  mkdirSync(join(dir, 'tmp'));
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  writeFileSync(join(repo, '.pan', 'continue.json'), '{}\n');
  git('add', '-f', '.');
  git('commit', '-q', '-m', 'base');
  writeFileSync(join(repo, 'a.txt'), 'two\n');
  writeFileSync(join(repo, 'new.txt'), 'untracked\n');
  // Without a helper: what every other capture must give.
  await Effect.runPromise(captureCheckpoint(repo, 'conv-1', 'expected'));
  vi.stubEnv('TMPDIR', join(dir, 'tmp'));
  direct = [];
  startSpawnHelper();
  subscribe('child_process', onDirect);
});
afterEach(() => {
  unsubscribe('child_process', onDirect);
  stopSpawnHelper();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it('starts none of its gits directly, in full and with the last tree again; a deletion does', async () => {
  await capture('te-1');
  await capture('tb-2');
  expect(direct).toEqual([]);
  expect([tree('te-1'), tree('tb-2')]).toEqual([tree('expected'), tree('expected')]);
  expect(git('ls-tree', '-r', '--name-only', tree('te-1')).split('\n')).toEqual(['a.txt', 'new.txt']);

  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  direct = [];
  expect(await pruneCheckpointRefsForAgents(repo, ['conv-1'])).toBe(3);
  expect(direct).toHaveLength(3);
  for (const args of direct) expect(args).toMatch(/^update-ref -d refs\/pan\/turn\/conv-1\//);
});

it.each(STEPS)('takes the whole checkpoint again when the helper dies during %s', async (step) => {
  const { runs, reached, go } = gitThatKillsItsHelper(step);
  writeFileSync(go, '');
  await capture('te-1');

  expect(existsSync(reached)).toBe(true);
  expect(tree('te-1')).toBe(tree('expected'));
  const indexes = [...new Set(runs().map(({ index }) => index).filter(Boolean))];
  expect(indexes).toHaveLength(2);
  const stepsOn = (index: string) => STEPS.filter((name) => runs().some((run) => run.index === index && run.args.includes(name)));
  // The first try ends with the lost step, the second has them all, and none ran twice on one index.
  expect(stepsOn(indexes[0]!)).toEqual(STEPS.slice(0, 4).slice(0, STEPS.indexOf(step) + 1));
  expect(stepsOn(indexes[1]!)).toEqual(STEPS.slice(0, 4));
  for (const index of indexes) {
    for (const name of STEPS) expect(runs().filter((run) => run.index === index && run.args.includes(name)).length).toBeLessThan(2);
  }
  expect(readdirSync(join(dir, 'tmp'))).toEqual([]);
});

it('takes the checkpoint in full when the helper dies while the last tree is committed again', async () => {
  await capture('te-1');
  const { reached, go } = gitThatKillsItsHelper('commit-tree');
  writeFileSync(go, '');
  await capture('tb-2');
  expect(existsSync(reached)).toBe(true);
  expect(tree('tb-2')).toBe(tree('expected'));
});

it('does not begin again after the time limit of the caller', async () => {
  const { runs, reached, go } = gitThatKillsItsHelper('write-tree');
  const waiting = Effect.runPromise(captureTurnCheckpoint(repo, 'conv-1', 'te-1').pipe(Effect.timeout(Duration.millis(1_500)))).then(() => 'taken', () => 'given up');
  await eventually(() => expect(existsSync(reached)).toBe(true));
  await expect(waiting).resolves.toBe('given up');
  const lost = spawnHelperPid();
  writeFileSync(go, '');
  // A second later there is a new helper, and a second try would have started long before.
  await eventually(() => expect([spawnHelperPid(), null]).not.toContain(lost));
  await eventually(() => expect(readdirSync(join(dir, 'tmp'))).toEqual([]));
  await eventually(() => expect(spawnHelperPid()).not.toBeNull());
  expect(new Set(runs().map(({ index }) => index).filter(Boolean)).size).toBe(1);
  expect(() => tree('te-1')).toThrow();
});
