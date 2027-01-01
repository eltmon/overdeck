/** PAN-8411: the shutdown handler owns the exit, and only when a shutdown signal started it. */
import { Cause, Exit } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A fresh module for each test: who owns the exit is module state. */
async function load(): Promise<typeof import('../shutdown-exit.js')> {
  vi.resetModules();
  return import('../shutdown-exit.js');
}

let exit: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  exit = vi.fn();
  vi.spyOn(process, 'exit').mockImplementation(exit as unknown as typeof process.exit);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('shutdownTeardown', () => {
  it('leaves the exit to the handler once it began, also when the server fiber ended first', async () => {
    const { beginShutdown, shutdownTeardown } = await load();
    const onExit = vi.fn();

    // runMain's listener runs before the handler's, so the teardown can be called first.
    shutdownTeardown(Exit.failCause(Cause.interrupt(1)), onExit);
    beginShutdown();
    await vi.advanceTimersByTimeAsync(0);

    expect(onExit).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it.each([
    ['an interrupt', Exit.failCause(Cause.interrupt(1)), 130],
    ['a failure, such as a failed port bind', Exit.fail(new Error('EADDRINUSE')), 1],
  ])("ends with the code of Effect's default teardown after %s without a shutdown signal", async (_name, fiberExit, code) => {
    const { shutdownTeardown } = await load();
    const onExit = vi.fn();

    shutdownTeardown(fiberExit, onExit);
    await vi.advanceTimersByTimeAsync(0);

    expect(onExit).toHaveBeenCalledExactlyOnceWith(code);
  });
});

describe('beginShutdown', () => {
  it('warns and exits with code 0 when the shutdown is still running after 4 seconds', async () => {
    const { beginShutdown, SHUTDOWN_LIMIT_MS } = await load();

    beginShutdown();
    await vi.advanceTimersByTimeAsync(SHUTDOWN_LIMIT_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(SHUTDOWN_LIMIT_MS).toBe(4_000);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('did not finish within 4000 ms'));
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });
});
