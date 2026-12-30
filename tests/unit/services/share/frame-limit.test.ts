/** PAN-8155: the room message cap of Shared Sessions, alone and inside RoomHost.webSocketMessage. */
import { beforeAll, describe, expect, it } from 'vitest';
import { frameAllowed } from '../../../../services/share/src/frame-limit.ts';
import { fakeRoom, stubWorkerGlobals } from '../../../helpers/share/fake-room.ts';

const LIMIT = 3000;

/** A binding that counts per key and refuses from call LIMIT + 1, like the one in wrangler.jsonc. */
function countingLimiter() {
  const counts = new Map<string, number>();
  const binding = {
    limit: async ({ key }: { key: string }) => {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return { success: next <= LIMIT };
    },
  } as unknown as RateLimit;
  return { counts, binding };
}

const candidate = (githubId: number, n: number) =>
  JSON.stringify({ type: 'signal', githubId, data: { candidate: { candidate: `candidate:${n}`, sdpMid: '0', sdpMLineIndex: 0 } } });

beforeAll(stubWorkerGlobals);

describe('frameAllowed', () => {
  it('follows the binding and allows when it is unbound or fails', async () => {
    const refuse = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    const failing = { limit: async () => { throw new Error('down'); } } as unknown as RateLimit;
    expect(await frameAllowed(refuse, 'host:1')).toBe(false);
    expect(await frameAllowed(undefined, 'host:1')).toBe(true);
    expect(await frameAllowed(failing, 'host:1')).toBe(true);
  });
});

describe('RoomHost message limit', () => {
  it('a host that sends 2,000 candidates at once stays connected and they arrive in order', async () => {
    const limiter = countingLimiter();
    const t = await fakeRoom({ env: { FRAME_LIMIT: limiter.binding } });
    const host = await t.host();
    const viewer = await t.admittedViewer(host, 100);
    viewer.sent.length = 0;
    await Promise.all(Array.from({ length: 2000 }, (_, n) => t.room.webSocketMessage(host.ws, candidate(100, n))));
    await t.settle();
    expect(host.closed).toBeNull();
    const seen = viewer.sent.map((f) => (f as { data: { candidate: { candidate: string } } }).data.candidate.candidate);
    expect(seen).toEqual(Array.from({ length: 2000 }, (_, n) => `candidate:${n}`));
  });

  it('closes the socket with 1008 at the message over the limit and drops what still arrives', async () => {
    const limiter = countingLimiter();
    const t = await fakeRoom({ env: { FRAME_LIMIT: limiter.binding } });
    const host = await t.host();
    const viewer = await t.admittedViewer(host, 100);
    const used = limiter.counts.get('host:1') ?? 0;
    for (let n = used; n < LIMIT; n++) await t.room.webSocketMessage(host.ws, candidate(100, n));
    await t.settle();
    expect(host.closed).toBeNull();
    await t.room.webSocketMessage(host.ws, candidate(100, LIMIT));
    await t.settle();
    expect(host.closed).toEqual({ code: 1008, reason: 'too many messages' });

    viewer.sent.length = 0;
    await t.room.webSocketMessage(host.ws, candidate(100, LIMIT + 1));
    await t.settle();
    expect(viewer.sent).toEqual([]);
    expect(limiter.counts.get('host:1')).toBe(LIMIT + 1);
  });

  it('a viewer over the limit loses only its own socket; the host is counted apart', async () => {
    const limiter = countingLimiter();
    const t = await fakeRoom({ env: { FRAME_LIMIT: limiter.binding } });
    const host = await t.host();
    // The same GitHub id would share one count if the role were not part of the key.
    const viewer = await t.viewer(100);
    const before = limiter.counts.get('host:1') ?? 0;
    for (let n = 0; n <= LIMIT; n++) await t.room.webSocketMessage(viewer.ws, JSON.stringify({ type: 'ice-servers' }));
    await t.settle();
    expect(viewer.closed?.code).toBe(1008);
    expect(host.closed).toBeNull();
    expect(limiter.counts.get('host:1') ?? 0).toBe(before);
    expect(limiter.counts.get('viewer:100')).toBe(LIMIT + 1);
  });
});
