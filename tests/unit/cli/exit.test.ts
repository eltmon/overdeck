/**
 * PAN-6907: exitCli runs the finalizer, then drains queued output, then exits —
 * in that order, and it does not exit while the drain is still pending.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { exitCli, registerCliExitFinalizer } from '../../../src/cli/exit.js';

describe('exitCli (PAN-6907)', () => {
  afterEach(() => {
    registerCliExitFinalizer(async () => undefined);
  });

  it('runs the finalizer, then the drain, then exits with the code', async () => {
    const order: string[] = [];
    const finalize = vi.fn(async () => {
      order.push('finalize');
    });
    registerCliExitFinalizer(finalize);
    const drain = vi.fn(async () => {
      order.push('drain');
    });
    const exit = vi.fn((_code: number): never => {
      order.push('exit');
      throw new Error('exited');
    });

    await expect(exitCli(3, exit, drain)).rejects.toThrow('exited');

    expect(finalize).toHaveBeenCalledWith(3);
    expect(order).toEqual(['finalize', 'drain', 'exit']);
    expect(exit).toHaveBeenCalledWith(3);
  });

  it('does not exit while the drain is pending', async () => {
    let release: (() => void) | undefined;
    const drain = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const exit = vi.fn((_code: number): never => {
      throw new Error('exited');
    });

    const pending = exitCli(0, exit, drain).catch((error) => error);

    await Promise.resolve();
    await Promise.resolve();
    expect(exit).not.toHaveBeenCalled();

    release?.();
    await pending;
    expect(exit).toHaveBeenCalledWith(0);
  });
});
