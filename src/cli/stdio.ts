/**
 * Delivery of CLI output at exit (PAN-6907).
 *
 * Node writes to a pipe asynchronously, and `process.exit()` drops what is still
 * queued. Every CLI exit path calls `drainStdio()` first. There is no timeout: a
 * timeout would cut the output off again without a message.
 *
 * This module has no runtime imports, so every boot step can use it.
 */
import type { Writable } from 'node:stream';

function stdio(): readonly Writable[] {
  return [process.stdout, process.stderr];
}

function drained(stream: Writable): Promise<void> | undefined {
  if (stream.writableLength === 0 || stream.destroyed) return undefined;
  return new Promise((resolve) => {
    // A reader that closed early ends the wait too.
    stream.once('error', () => resolve());
    // The callback of an empty write runs after every write queued before it.
    stream.write('', () => resolve());
  });
}

/** Resolves when the queued output is written or its reader is gone. */
export async function drainStdio(streams: readonly Writable[] = stdio()): Promise<void> {
  await Promise.all(streams.map(drained));
}

/**
 * Ignores EPIPE, so a reader that closes early (`| head`) neither stops the command
 * nor prints a stack trace. The listener stays attached: every later write emits again.
 */
export function ignoreClosedReaders(streams: readonly Writable[] = stdio()): void {
  for (const stream of streams) {
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') throw error;
    });
  }
}
