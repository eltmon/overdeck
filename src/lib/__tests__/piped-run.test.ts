import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runPiped, type SpawnPiped } from '../piped-run.js';

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => true);
}

function harness() {
  const child = new FakeChild();
  const spawn = vi.fn<SpawnPiped>(() => child as unknown as ReturnType<SpawnPiped>);
  const lines: string[] = [];
  const options = { onLine: (line: string) => lines.push(line), timeoutMs: 1000, timeoutLine: 'Too slow.', spawn };
  return { child, spawn, lines, options };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('runPiped (PAN-6557)', () => {
  it('kills a child that never exits, reports the timeout line and resolves 1', async () => {
    const { child, lines, options } = harness();
    let code: number | undefined;
    void runPiped('brew', ['install', 'tmux'], options).then((value) => (code = value));
    await vi.advanceTimersByTimeAsync(999);
    expect(child.kill).not.toHaveBeenCalled();
    expect(code).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(lines).toEqual(['Too slow.']);
    expect(code).toBe(1);
  });

  it('passes a given env to spawn', async () => {
    const { child, spawn, options } = harness();
    const env = { PATH: '/opt/homebrew/bin', NONINTERACTIVE: '1' };
    const exit = runPiped('brew', ['install', 'tmux'], { ...options, env });
    expect(spawn).toHaveBeenCalledWith('brew', ['install', 'tmux'], { stdio: ['ignore', 'pipe', 'pipe'], env });
    child.emit('close', 0);
    expect(await exit).toBe(0);
  });

  it('gives spawn no env key when no env is given', async () => {
    const { child, spawn, options } = harness();
    const exit = runPiped('brew', [], options);
    expect(Object.keys(spawn.mock.calls[0][2])).toEqual(['stdio']);
    child.emit('close', 3);
    expect(await exit).toBe(3);
  });

  it('resolves 1 with the message when the spawn fails, whether it emits or throws', async () => {
    const emitted = harness();
    const exit = runPiped('missing', [], emitted.options);
    emitted.child.emit('error', new Error('spawn missing ENOENT'));
    expect(await exit).toBe(1);
    expect(emitted.lines).toEqual(['spawn missing ENOENT']);

    const thrown = harness();
    thrown.spawn.mockImplementation(() => {
      throw new Error('bad cwd');
    });
    expect(await runPiped('missing', [], thrown.options)).toBe(1);
    expect(thrown.lines).toEqual(['bad cwd']);
  });
});
