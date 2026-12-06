/**
 * PAN-6151: async child-process spawns are counted by source through the
 * `child_process` diagnostics channel.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  _resetChildSpawnCounterForTests,
  classifyChildSpawn,
  formatChildSpawnCounts,
  startChildSpawnCounter,
  stopChildSpawnCounter,
  takeChildSpawnCounts,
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
