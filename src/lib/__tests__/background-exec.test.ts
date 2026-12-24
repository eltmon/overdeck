/** PAN-6176: background reads share a limit; a burst waits its turn, and no failure keeps a slot. */
import { execFile } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Child { kill: ReturnType<typeof vi.fn>; args: string[]; options: { timeout?: number }; settle: (error?: Error) => void }
const children = vi.hoisted(() => [] as Child[]);
vi.mock('node:child_process', async (importOriginal) => {
  function execFile(): void { /* the exempt, direct call */ }
  (execFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] =
    (_file: string, args: string[], options: Child['options']) => {
      const kill = vi.fn();
      const exited = new Promise((resolve, reject) => {
        children.push({ kill, args, options, settle: (error) => (error ? reject(error) : resolve({ stdout: args[0], stderr: '' })) });
      });
      return Object.assign(exited, { child: { kill } });
    };
  return { ...(await importOriginal<typeof import('node:child_process')>()), execFile };
});

import {
  BACKGROUND_CHILD_TIMEOUT_MS, BACKGROUND_CHILDREN_MAX, BACKGROUND_KILL_GRACE_MS, BACKGROUND_STARTS_PER_TURN,
  backgroundExecFile, backgroundExecLoad, runBackgroundFirst,
} from '../background-exec.js';
import { runGh } from '../github-quota/run-gh.js';

const realTurn = setImmediate;
const turns = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i += 1) await new Promise<void>((resolve) => { realTurn(resolve); });
};
const burst = (count: number) => Array.from({ length: count }, (_, i) => backgroundExecFile('git', [String(i)]));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  children.length = 0;
});
afterEach(async () => {
  while (backgroundExecLoad().running > 0 || backgroundExecLoad().waiting > 0) {
    for (const child of children) child.settle();
    await turns(2);
    vi.advanceTimersByTime(BACKGROUND_CHILD_TIMEOUT_MS + BACKGROUND_KILL_GRACE_MS);
  }
  vi.useRealTimers();
});

describe('backgroundExecFile', () => {
  it('starts a few children in each turn, and never more than the limit', async () => {
    const calls = burst(20);
    await Promise.resolve();
    expect(children).toHaveLength(BACKGROUND_STARTS_PER_TURN);
    await turns(30);
    expect(children).toHaveLength(BACKGROUND_CHILDREN_MAX);
    expect(backgroundExecLoad()).toEqual({ running: BACKGROUND_CHILDREN_MAX, waiting: 20 - BACKGROUND_CHILDREN_MAX });

    children[0]!.settle();
    await turns(3);
    expect(children).toHaveLength(BACKGROUND_CHILDREN_MAX + 1);
    expect((await calls[0]!).stdout).toBe('0');
    expect(children.map((child) => child.args[0])).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8']);
  });

  it('starts the children of runBackgroundFirst before all that wait, within the same limit, and times them (PAN-7251)', async () => {
    const before = burst(BACKGROUND_CHILDREN_MAX + 5);
    await turns(BACKGROUND_CHILDREN_MAX);
    expect(children).toHaveLength(BACKGROUND_CHILDREN_MAX);

    const scan = runBackgroundFirst(async () => {
      await Promise.all([backgroundExecFile('git', ['scan-1']), backgroundExecFile('git', ['scan-2'])]);
      return (await backgroundExecFile('git', ['scan-3'])).stdout;
    });
    const later = backgroundExecFile('git', ['later']);
    await turns(3);
    // Nothing starts over the limit, first or not.
    expect(children).toHaveLength(BACKGROUND_CHILDREN_MAX);

    children[0]!.settle();
    children[1]!.settle();
    await turns(4);
    expect(children.slice(BACKGROUND_CHILDREN_MAX).map((child) => child.args[0])).toEqual(['scan-1', 'scan-2']);
    for (const child of children.slice(BACKGROUND_CHILDREN_MAX)) child.settle();
    await turns(4);
    // scan-3 was asked for after their places went to others, so it gets the next free one, before the rest that wait.
    expect(children.slice(BACKGROUND_CHILDREN_MAX + 2).map((child) => child.args[0])).toEqual([String(BACKGROUND_CHILDREN_MAX), String(BACKGROUND_CHILDREN_MAX + 1)]);
    children[2]!.settle();
    await turns(4);
    expect(children.at(-1)!.args[0]).toBe('scan-3');

    for (let i = 0; i < 12; i += 1) { for (const child of children) child.settle(); await turns(2); }
    const { value, timing } = await scan;
    expect(value).toBe('scan-3');
    expect(timing.children).toBe(3);
    expect(timing.waitedMs).toBeGreaterThan(0);
    await Promise.all([...before, later]);
    // The others kept their order.
    expect(children.map((child) => child.args[0]).filter((arg) => !arg!.startsWith('scan'))).toEqual([...Array.from({ length: BACKGROUND_CHILDREN_MAX + 5 }, (_, i) => String(i)), 'later']);
  });

  it('gives the slot back when a child fails', async () => {
    const calls = burst(BACKGROUND_CHILDREN_MAX + 1);
    await turns(10);
    children[3]!.settle(new Error('exit 128'));
    await expect(calls[3]).rejects.toThrow('exit 128');
    await turns(3);
    expect(children).toHaveLength(BACKGROUND_CHILDREN_MAX + 1);
  });

  it('gives every child a timeout, and kills one that outlives it and takes the slot back', async () => {
    const calls = [...burst(BACKGROUND_CHILDREN_MAX), backgroundExecFile('git', ['last'], { timeout: 1_000 })];
    await turns(10);
    expect(children.every((child) => child.options.timeout === BACKGROUND_CHILD_TIMEOUT_MS)).toBe(true);
    vi.advanceTimersByTime(BACKGROUND_CHILD_TIMEOUT_MS + BACKGROUND_KILL_GRACE_MS);
    expect(children[0]!.kill).toHaveBeenCalledWith('SIGKILL');
    await turns(3);
    expect(children.at(-1)).toMatchObject({ args: ['last'], options: { timeout: 1_000 } });

    // A late exit does not free the slot a second time.
    children[0]!.settle();
    await calls[0];
    await turns(1);
    expect(backgroundExecLoad().running).toBe(1);
  });

  it("starts a merge's `gh` at once while the limit is reached, and makes a poller's wait", async () => {
    void burst(BACKGROUND_CHILDREN_MAX);
    await turns(10);
    const poll = runGh(['pr', 'list'], { caller: 'pr-cache' });
    const merge = runGh(['pr', 'merge', '1'], { caller: 'merge' });
    await turns(3);
    expect(children.slice(BACKGROUND_CHILDREN_MAX).map((child) => child.args)).toEqual([['pr', 'merge', '1']]);

    children.at(-1)!.settle();
    await merge;
    children[0]!.settle();
    await turns(3);
    expect(children.at(-1)!.args).toEqual(['pr', 'list']);
    children.at(-1)!.settle();
    await poll;
  });

  it('leaves a direct call alone while the limit is reached', async () => {
    void burst(BACKGROUND_CHILDREN_MAX + 5);
    await turns(10);
    expect(backgroundExecLoad().waiting).toBe(5);
    expect(() => execFile('tmux', ['send-keys'])).not.toThrow();
    expect(backgroundExecLoad().waiting).toBe(5);
  });
});
