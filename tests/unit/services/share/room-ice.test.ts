/** PAN-8155: which ICE servers a room answers with, by the relay right of its host. */
import { beforeAll, describe, expect, it } from 'vitest';
import { fakeRoom, stubWorkerGlobals } from '../../../helpers/share/fake-room.ts';

const STUN_ONLY = { type: 'ice-servers', iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] };
const TURN = { type: 'ice-servers', iceServers: [{ urls: ['turn:turn.cloudflare.com:3478'], username: 'u', credential: 'c' }] };

/** A room with a TURN key, a counted mint limit and a recorded Cloudflare API. */
async function setup(relay: boolean | undefined) {
  const fetched: string[] = [];
  const minted: string[] = [];
  const t = await fakeRoom({
    relay,
    env: {
      TURN_KEY_ID: 'key',
      TURN_KEY_API_TOKEN: 'token',
      TURN_MINT_LIMIT: { limit: async ({ key }: { key: string }) => { minted.push(key); return { success: true }; } } as unknown as RateLimit,
    },
    fetch: async (input) => {
      fetched.push(String(input));
      return Response.json({ iceServers: TURN.iceServers }, { status: 201 });
    },
  });
  const host = await t.host();
  const viewer = await t.admittedViewer(host, 100);
  host.sent.length = 0;
  viewer.sent.length = 0;
  await t.room.webSocketMessage(host.ws, JSON.stringify({ type: 'ice-servers' }));
  await t.room.webSocketMessage(viewer.ws, JSON.stringify({ type: 'ice-servers' }));
  await t.settle();
  return { t, host, viewer, fetched, minted };
}

beforeAll(stubWorkerGlobals);

describe('ICE servers of a room (PAN-8155)', () => {
  it('a free host and its viewer get exactly the STUN entry, with no request and no mint counted', async () => {
    const { host, viewer, fetched, minted } = await setup(false);
    expect(host.sent).toEqual([STUN_ONLY]);
    expect(viewer.sent).toEqual([STUN_ONLY]);
    expect(fetched).toEqual([]);
    expect(minted).toEqual([]);
  });

  it.each([['a relay host', true], ['a room stored without the field', undefined]] as const)('%s still mints TURN for both', async (_name, relay) => {
    const { host, viewer, fetched, minted } = await setup(relay);
    expect(host.sent).toEqual([TURN]);
    expect(viewer.sent).toEqual([TURN]);
    expect(fetched).toHaveLength(2);
    expect(fetched[0]).toContain('https://rtc.live.cloudflare.com/');
    expect(minted).toEqual(['gh:1', 'gh:100']);
  });

  it('a lobby viewer of a free host still gets not_admitted', async () => {
    const t = await fakeRoom({ relay: false });
    await t.host();
    const viewer = await t.viewer(100);
    viewer.sent.length = 0;
    await t.room.webSocketMessage(viewer.ws, JSON.stringify({ type: 'ice-servers' }));
    expect(viewer.sent).toEqual([{ type: 'error', code: 'not_admitted' }]);
  });
});
