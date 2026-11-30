/**
 * PAN-5701: a share viewer whose device was revoked is closed with 4001 by the room's device
 * re-check. DEVICE_RECHECK_MS=0 makes the first check due at once; the viewer's first frame runs it.
 * (The room's alarm runs the same check for idle viewers. Locally, miniflare does not deliver a
 * close made inside an alarm handler to a dispatchFetch client until teardown, so the frame path
 * carries the socket-level assertion here; the alarm scheduling is in RoomHost.rearm.)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startShareWorker, tokenFor, type ShareWorker } from '../../../helpers/share/share-worker.ts';

const HOST = { id: 0x51, login: 'host' };
const KEPT = { id: 0x52, login: 'kept' };
const REVOKED = { id: 0x53, login: 'revoked' };
let worker: ShareWorker;

beforeAll(async () => {
  worker = await startShareWorker({ users: [HOST, KEPT, REVOKED], revokedDeviceIds: [`d${REVOKED.id}`], vars: { DEVICE_RECHECK_MS: '0' } });
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

interface Joined {
  readonly ws: WebSocket;
  /** Resolves with the close code, recorded from the moment the socket was accepted. */
  readonly closed: Promise<number>;
}

const within = (promise: Promise<number>, ms: number): Promise<number | null> =>
  Promise.race([promise, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);

async function join(shortCode: string, githubId: number): Promise<Joined> {
  const res = (await worker.mf.dispatchFetch(`${worker.base}/v1/rooms/${shortCode}/join?v=1`, {
    headers: { Upgrade: 'websocket', Authorization: `Bearer ${tokenFor(githubId)}` },
  })) as unknown as Response & { webSocket: WebSocket | null };
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  const closed = new Promise<number>((resolve) => ws.addEventListener('close', (event) => resolve(event.code)));
  ws.accept();
  return { ws, closed };
}

describe('share viewer device revocation (PAN-5701)', () => {
  it('closes a revoked viewer with 4001 on its next frame and keeps an active one', async () => {
    const created = await worker.mf.dispatchFetch(`${worker.base}/v1/rooms`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor(HOST.id)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: { kind: 'conversation', conversationId: 'c-5701' } }),
    });
    expect(created.status).toBe(201);
    const { shortCode } = (await created.json()) as { shortCode: string };

    const kept = await join(shortCode, KEPT.id);
    const revoked = await join(shortCode, REVOKED.id);
    // Any frame but the runtime-answered "ping" reaches the room and runs the re-check.
    kept.ws.send(JSON.stringify({ type: 'hello-room' }));
    revoked.ws.send(JSON.stringify({ type: 'hello-room' }));

    expect(await within(revoked.closed, 20_000)).toBe(4001);
    expect(await within(kept.closed, 3_000)).toBeNull();
    kept.ws.close(1000, 'done');
  }, 60_000);
});
