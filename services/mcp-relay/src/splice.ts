// PAN-5491 (PAN-5058 S-B, D-6, FR-2): copy bytes unchanged between the public
// TCP socket and the machine's data socket. The relay never looks inside: the
// ClientHello it already read goes first, then both directions are piped with
// backpressure. One side ending ends the other side's writable, and both are
// destroyed only after that writable finishes, so queued bytes still arrive.

import type { Duplex, Writable } from 'node:stream';
import type { Scheduler } from './tunnels.ts';

export interface SpliceResult {
  readonly bytesIn: number;
  readonly bytesOut: number;
  readonly outcome: 'closed' | 'idle_timeout' | 'error';
}

export function splice(
  publicSide: Duplex,
  machineSide: Duplex,
  initial: Buffer,
  opts: { idleMs: number; scheduler: Scheduler; onEnd: (result: SpliceResult) => void },
): { destroy(): void } {
  const { idleMs, scheduler, onEnd } = opts;
  let bytesIn = initial.length;
  let bytesOut = 0;
  let done = false;
  let idleTimer: unknown;

  function finish(outcome: SpliceResult['outcome']): void {
    if (done) return;
    done = true;
    scheduler.clearTimeout(idleTimer);
    publicSide.destroy();
    machineSide.destroy();
    onEnd({ bytesIn, bytesOut, outcome });
  }

  function armIdle(): void {
    if (done) return;
    scheduler.clearTimeout(idleTimer);
    idleTimer = scheduler.setTimeout(() => finish('idle_timeout'), idleMs);
  }

  function finishAfter(writable: Writable): void {
    if (writable.writableFinished) finish('closed');
    else writable.once('finish', () => finish('closed'));
  }

  publicSide.on('data', (chunk: Buffer) => {
    bytesIn += chunk.length;
    armIdle();
  });
  machineSide.on('data', (chunk: Buffer) => {
    bytesOut += chunk.length;
    armIdle();
  });
  publicSide.once('end', () => finishAfter(machineSide));
  machineSide.once('end', () => finishAfter(publicSide));
  for (const side of [publicSide, machineSide]) {
    side.on('error', () => finish('error'));
    side.once('close', () => finish('closed'));
  }

  if (initial.length > 0) machineSide.write(initial);
  publicSide.pipe(machineSide);
  machineSide.pipe(publicSide);
  armIdle();

  return { destroy: () => finish('closed') };
}
