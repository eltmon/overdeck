import { duplexPair, type Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { splice, type SpliceResult } from '../../../../services/mcp-relay/src/splice.ts';
import { systemScheduler } from '../../../../services/mcp-relay/src/tunnels.ts';

const IDLE_MS = 300_000;
const INITIAL = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05]);

/** `publicSide`/`machineSide` go to splice; the test drives the other ends. */
function setup() {
  const [publicSide, publicEnd] = duplexPair();
  const [machineSide, machineEnd] = duplexPair();
  const results: SpliceResult[] = [];
  const handle = splice(publicSide, machineSide, INITIAL, {
    idleMs: IDLE_MS,
    scheduler: systemScheduler,
    onEnd: (result) => results.push(result),
  });
  return { publicSide, publicEnd, machineSide, machineEnd, results, handle };
}

function collect(stream: Duplex): { bytes: () => Buffer } {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return { bytes: () => Buffer.concat(chunks) };
}

describe('splice (PAN-5491 W-6)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('copies the initial bytes first, then both directions unchanged', async () => {
    const { publicEnd, machineEnd, results } = setup();
    const atMachine = collect(machineEnd);
    const atPublic = collect(publicEnd);
    publicEnd.write('abc');
    machineEnd.write('xyz');
    await vi.advanceTimersByTimeAsync(0);
    expect(atMachine.bytes()).toEqual(Buffer.concat([INITIAL, Buffer.from('abc')]));
    expect(atPublic.bytes().toString()).toBe('xyz');

    publicEnd.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([{ bytesIn: INITIAL.length + 3, bytesOut: 3, outcome: 'closed' }]);
  });

  it('closes both sides after idleMs without traffic', async () => {
    const { publicSide, machineSide, results } = setup();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(publicSide.destroyed).toBe(false);
    expect(machineSide.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(publicSide.destroyed).toBe(true);
    expect(machineSide.destroyed).toBe(true);
    expect(results).toEqual([{ bytesIn: INITIAL.length, bytesOut: 0, outcome: 'idle_timeout' }]);
  });

  it('resets the idle timer on traffic in either direction', async () => {
    const { publicSide, machineEnd, results } = setup();
    collect(machineEnd);
    await vi.advanceTimersByTimeAsync(200_000);
    machineEnd.write('x');
    await vi.advanceTimersByTimeAsync(100_000);
    expect(publicSide.destroyed).toBe(false);
    expect(results).toEqual([]);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(results.map((r) => r.outcome)).toEqual(['idle_timeout']);
  });

  it('reports once when both sides close', async () => {
    const { publicSide, machineSide, results } = setup();
    publicSide.destroy();
    machineSide.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toHaveLength(1);
    expect(results[0]!.outcome).toBe('closed');
  });

  it('reports an error outcome when a side errors', async () => {
    const { publicSide, machineSide, results } = setup();
    publicSide.destroy(new Error('reset'));
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([{ bytesIn: INITIAL.length, bytesOut: 0, outcome: 'error' }]);
    expect(machineSide.destroyed).toBe(true);
  });

  it('destroy() closes both sides and reports closed', async () => {
    const { publicSide, machineSide, results, handle } = setup();
    handle.destroy();
    handle.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(publicSide.destroyed && machineSide.destroyed).toBe(true);
    expect(results).toEqual([{ bytesIn: INITIAL.length, bytesOut: 0, outcome: 'closed' }]);
  });

  it('delivers a queued 1 MiB tail before closing', async () => {
    const { publicEnd, machineEnd, results } = setup();
    collect(machineEnd);
    const tail = Buffer.alloc(1_048_576, 0x5a);
    machineEnd.write(tail);
    machineEnd.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([]);

    const atPublic = collect(publicEnd);
    const ended = new Promise<void>((resolve) => publicEnd.once('end', () => resolve()));
    await vi.advanceTimersByTimeAsync(0);
    await ended;
    await vi.advanceTimersByTimeAsync(0);
    expect(atPublic.bytes().length).toBe(1_048_576);
    expect(atPublic.bytes().equals(tail)).toBe(true);
    expect(results).toEqual([{ bytesIn: INITIAL.length, bytesOut: 1_048_576, outcome: 'closed' }]);
  });
});
