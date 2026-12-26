/**
 * PAN-6151: async child-process spawns are counted by source through the
 * `child_process` diagnostics channel. PAN-6174 adds per-window caller
 * attribution: the busiest `<command> <subcommand> <caller>` keys.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BACKGROUND_STARTS_PER_TURN, backgroundExecFile } from '../../../../lib/background-exec.js';
import { execFileOnce, execFileRead, startSpawnHelper, stopSpawnHelper } from '../../../../lib/spawn-helper/client.js';
import {
  _recordChildSpawnCallerForTests,
  _resetChildSpawnCounterForTests,
  attributeSpawnCaller,
  classifyChildSpawn,
  formatChildSpawnCallers,
  formatChildSpawnCounts,
  spawnCommandName,
  spawnSubcommand,
  startChildSpawnCounter,
  stopChildSpawnCounter,
  takeChildSpawnCallers,
  takeChildSpawnCounts,
  takeHelperStarts,
} from '../child-spawn-counter.js';

const execFileAsync = promisify(execFile);
/** A real, local, shell-free child: this Node binary evaluating nothing. */
const spawnNode = () => execFileAsync(process.execPath, ['-e', '']);

beforeEach(() => {
  _resetChildSpawnCounterForTests();
});

afterEach(() => {
  _resetChildSpawnCounterForTests();
});

describe('classifyChildSpawn (ac1)', () => {
  it('names git, gh and glab, including a shell -c command line', () => {
    expect(classifyChildSpawn('git', ['git', 'status'])).toBe('git');
    expect(classifyChildSpawn('/usr/bin/gh', ['/usr/bin/gh', 'pr', 'list'])).toBe('gh');
    expect(classifyChildSpawn('/bin/sh', ['/bin/sh', '-c', 'glab mr list'])).toBe('glab');
  });

  it('counts anything else as other', () => {
    expect(classifyChildSpawn('ps', ['ps', '-eo', 'pid'])).toBe('other');
    expect(classifyChildSpawn(null, null)).toBe('other');
  });
});

describe('the spawn counter (ac2)', () => {
  it('counts what the spawn helper starts, with its caller, and once more by itself (PAN-7253)', async () => {
    startSpawnHelper();
    startChildSpawnCounter();
    try {
      await (async function readerOne() { await backgroundExecFile('git', ['--version']); })();
      await (async function readerTwo() { await backgroundExecFile('git', ['--version']); })();
      await spawnNode();
      expect(takeChildSpawnCounts()).toEqual({ git: 2, gh: 0, glab: 0, other: 1 });
      expect(takeHelperStarts()).toBe(2);
      expect(takeHelperStarts()).toBe(0);
      await (async function readerOne() { await execFileAsync('git', ['--version']); })();
      expect(takeChildSpawnCallers().filter(({ caller }) => caller.startsWith('git'))).toEqual([
        { caller: 'git readerOne', count: 2, viaHelper: 1 },
        { caller: 'git readerTwo', count: 1, viaHelper: 1 },
      ]);
    } finally {
      stopSpawnHelper();
    }
  });

  it.each([['execFileRead', execFileRead], ['execFileOnce', execFileOnce]])('names the caller of %s, with a helper and without (PAN-7387)', async (_name, exec) => {
    startChildSpawnCounter();
    startSpawnHelper();
    try {
      await (async function viaTheHelper() { await exec('git', ['--version']); })();
    } finally {
      stopSpawnHelper();
    }
    await (async function startedDirectly() { await exec('git', ['--version']); })();
    // After `<` comes what called it, here at times the test runner.
    const named = takeChildSpawnCallers().map(({ caller, ...counts }) => ({ caller: caller.split('<')[0], ...counts }));
    expect(named.filter(({ caller }) => caller?.startsWith('git'))).toEqual([
      { caller: 'git startedDirectly', count: 1 },
      { caller: 'git viaTheHelper', count: 1, viaHelper: 1 },
    ]);
  });

  it('counts a spawn, hands the counts over once, then counts nothing after stop', async () => {
    startChildSpawnCounter();
    await spawnNode();

    const taken = takeChildSpawnCounts();
    expect(taken).toEqual({ git: 0, gh: 0, glab: 0, other: 1 });
    expect(takeChildSpawnCounts()).toEqual({ git: 0, gh: 0, glab: 0, other: 0 });

    stopChildSpawnCounter();
    await spawnNode();
    expect(takeChildSpawnCounts()).toEqual({ git: 0, gh: 0, glab: 0, other: 0 });
  });

  it('formats the counts for the event-loop warning', () => {
    expect(formatChildSpawnCounts({ git: 12, gh: 3, glab: 0, other: 7 })).toBe('git=12 gh=3 glab=0 other=7');
  });
});

describe('attributeSpawnCaller (PAN-6174, ac1)', () => {
  it('names the first two non-plumbing frames above the settled-TTL cache', () => {
    const stack = [
      'Error',
      '    at childSpawnListener (/d/server.js:1:1)',
      '    at Channel.publish (node:diagnostics_channel:156:9)',
      '    at new ChildProcess (node:internal/child_process:307:25)',
      '    at spawn (node:child_process:784:17)',
      '    at execFile (node:child_process:349:17)',
      '    at execFile (node:child_process:245:21)',
      '    at git (/d/server.js:19:58)',
      '    at loadGitStatus (/d/server.js:20:72)',
      '    at <anonymous> (/d/server.js:21:72)',
      '    at get (/d/server.js:77:50)',
      '    at readWorkspaceGitStatus (/d/server.js:21:55)',
    ].join('\n');
    expect(attributeSpawnCaller(stack)).toBe('loadGitStatus<readWorkspaceGitStatus');
  });

  it('returns unknown when every app frame is plumbing, or there are no app frames', () => {
    const onlyPlumbing = [
      'Error',
      '    at tmuxExecAsync (/d/server.js:1:1)',
      '    at async try (/d/server.js:2:1)',
    ].join('\n');
    expect(attributeSpawnCaller(onlyPlumbing)).toBe('unknown');

    const onlyNode = [
      'Error',
      '    at spawn (node:child_process:784:17)',
      '    at execFile (node:child_process:349:17)',
    ].join('\n');
    expect(attributeSpawnCaller(onlyNode)).toBe('unknown');
  });
});

describe('spawnCommandName / spawnSubcommand (PAN-6174, ac2)', () => {
  it('skips options and the values of options that take one', () => {
    expect(spawnSubcommand('tmux', ['tmux', '-L', 'overdeck', '-f', '/x.conf', 'capture-pane', '-t', 'a'])).toBe('capture-pane');
    expect(spawnSubcommand('git', ['git', '-C', '/r', 'status'])).toBe('status');
  });

  it('reads the command and subcommand out of a sh -c line', () => {
    expect(spawnCommandName('/bin/sh', ['/bin/sh', '-c', 'tmux list-sessions'])).toBe('tmux');
    expect(spawnSubcommand('/bin/sh', ['/bin/sh', '-c', 'tmux list-sessions'])).toBe('list-sessions');
  });

  it('keeps classifyChildSpawn passing for its existing cases', () => {
    expect(classifyChildSpawn('git', ['git', 'status'])).toBe('git');
    expect(classifyChildSpawn('/usr/bin/gh', ['/usr/bin/gh', 'pr', 'list'])).toBe('gh');
    expect(classifyChildSpawn('/bin/sh', ['/bin/sh', '-c', 'glab mr list'])).toBe('glab');
    expect(classifyChildSpawn('ps', ['ps', '-eo', 'pid'])).toBe('other');
    expect(classifyChildSpawn(null, null)).toBe('other');
  });
});

describe('caller attribution through a real spawn (PAN-6174, ac3)', () => {
  it('attributes a real spawn to the caller above a wrapper named like a plumbing frame', async () => {
    startChildSpawnCounter();

    async function execFileAsync(cmd: string, args: string[]): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        execFile(cmd, args, (error) => (error ? reject(error) : resolve()));
      });
    }

    async function spawnFromNamedTestCaller(): Promise<void> {
      await execFileAsync(process.execPath, ['-e', '']);
    }

    await spawnFromNamedTestCaller();

    const callers = takeChildSpawnCallers();
    expect(callers).toHaveLength(1);
    expect(callers[0]?.count).toBe(1);
    expect(callers[0]?.caller.startsWith('node spawnFromNamedTestCaller')).toBe(true);

    expect(takeChildSpawnCallers()).toEqual([]);
  });
});

describe('recordCaller cap and ranking (PAN-6174, ac4)', () => {
  it('counts a 201st distinct key under (other callers) once 200 keys are tracked', () => {
    for (let i = 0; i < 200; i += 1) _recordChildSpawnCallerForTests(`caller-${i}`);
    _recordChildSpawnCallerForTests('caller-200');

    const taken = takeChildSpawnCallers(500);
    expect(taken.find((entry) => entry.caller === 'caller-200')).toBeUndefined();
    expect(taken.find((entry) => entry.caller === '(other callers)')).toEqual({ caller: '(other callers)', count: 1 });
  });

  it('names the caller of a background child that waited for its turn (PAN-6176)', async () => {
    startChildSpawnCounter();
    async function readBranches(): Promise<void> {
      await backgroundExecFile(process.execPath, ['-e', '']);
    }
    async function refreshAll(): Promise<void> {
      await Promise.all(Array.from({ length: BACKGROUND_STARTS_PER_TURN + 2 }, async function refreshOne() { await readBranches(); }));
    }
    await refreshAll();
    const [taken, ...others] = takeChildSpawnCallers();
    expect(others).toEqual([]);
    expect(taken).toMatchObject({ caller: expect.stringMatching(/readBranches<refreshOne$/), count: BACKGROUND_STARTS_PER_TURN + 2 });
  });

  it('names 60 callers for the metrics and 8 in the warning (PAN-5972)', () => {
    for (let i = 0; i < 70; i += 1) _recordChildSpawnCallerForTests(`git log caller${i}`);
    const taken = takeChildSpawnCallers();
    expect(taken).toHaveLength(60);
    expect(formatChildSpawnCallers(taken).split(', ')).toHaveLength(8);
  });

  it('ranks by count descending, then caller name ascending', () => {
    for (let i = 0; i < 5; i += 1) _recordChildSpawnCallerForTests('high');
    for (let i = 0; i < 3; i += 1) _recordChildSpawnCallerForTests('zzz-low');
    for (let i = 0; i < 3; i += 1) _recordChildSpawnCallerForTests('aaa-low');

    expect(takeChildSpawnCallers(2)).toEqual([
      { caller: 'high', count: 5 },
      { caller: 'aaa-low', count: 3 },
    ]);
  });
});
