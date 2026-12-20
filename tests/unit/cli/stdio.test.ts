/**
 * PAN-6907: drainStdio waits for queued output or a closed reader; ignoreClosedReaders
 * silences repeated EPIPE but rethrows any other stream error.
 */
import { describe, expect, it, vi } from 'vitest';
import { Writable } from 'node:stream';

import { drainStdio, ignoreClosedReaders } from '../../../src/cli/stdio.js';

/**
 * A Writable whose first `_write` holds its callback until the test releases it, so
 * the first `write()` call stays pending and `writableLength` stays above 0. Every
 * later write (such as drainStdio's own empty probe write) completes immediately
 * once it is its turn, exactly as a real stream would once the reader catches up.
 */
function heldStream() {
  let heldCallback: (() => void) | undefined;
  let first = true;
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      if (first) {
        first = false;
        heldCallback = callback;
        return;
      }
      callback();
    },
  });
  return {
    stream,
    release: () => {
      const callback = heldCallback;
      if (!callback) throw new Error('no write pending to release');
      heldCallback = undefined;
      callback();
    },
  };
}

describe('drainStdio (PAN-6907)', () => {
  it('resolves only after that write completes', async () => {
    const { stream, release } = heldStream();
    stream.write('queued');
    expect(stream.writableLength).toBeGreaterThan(0);

    let resolved = false;
    const pending = drainStdio([stream]).then(() => {
      resolved = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(false);

    release();
    await pending;
    expect(resolved).toBe(true);
  });

  it('resolves and a spy shows no write call when writableLength is 0', async () => {
    const stream = new Writable({ write: (_chunk, _encoding, callback) => callback() });
    const writeSpy = vi.spyOn(stream, 'write');
    expect(stream.writableLength).toBe(0);

    await drainStdio([stream]);

    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('resolves when the queued write fails with EPIPE', async () => {
    const { stream } = heldStream();
    stream.write('queued');

    const pending = drainStdio([stream]);
    const error: NodeJS.ErrnoException = new Error('write EPIPE');
    error.code = 'EPIPE';
    stream.emit('error', error);

    await expect(pending).resolves.toBeUndefined();
  });
});

describe('ignoreClosedReaders (PAN-6907)', () => {
  it('survives two EPIPE errors in a row', () => {
    const stream = new Writable({ write: (_chunk, _encoding, callback) => callback() });
    ignoreClosedReaders([stream]);

    const epipe: NodeJS.ErrnoException = new Error('write EPIPE');
    epipe.code = 'EPIPE';

    expect(() => stream.emit('error', epipe)).not.toThrow();
    expect(() => stream.emit('error', epipe)).not.toThrow();
  });

  it('throws an error with any other code', () => {
    const stream = new Writable({ write: (_chunk, _encoding, callback) => callback() });
    ignoreClosedReaders([stream]);

    const other: NodeJS.ErrnoException = new Error('write EOTHER');
    other.code = 'EOTHER';

    expect(() => stream.emit('error', other)).toThrow('write EOTHER');
  });
});
