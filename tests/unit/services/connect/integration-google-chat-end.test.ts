/** PAN-7794: a Google Chat connection that ends leaves no route, event id or record behind. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { googleChatForwardBody } from '../../../../packages/contracts/src/google-chat.ts';
import { INSTALL_PATHS } from '../../../../services/connect/src/env.ts';
import {
  ACCOUNT_A, ACCOUNT_B, ADA, BO, clickEvent, googleChatWorld, type GoogleChatWorld, jsonAnswer, messageEvent, type ObjectCall, SPACE,
} from './google-chat-harness.ts';

const CONNECTION = `google-chat:${ADA}`;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

/** Keeps every call that awaits `wait` until `release`. */
function hold() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { release, wait: () => released };
}
/** Lets everything that waits for no held call finish. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

const delivered = (call: ObjectCall) => jsonAnswer(call.path === '/integration-event' ? { delivered: true, label: 'Studio' } : { ok: true });
/** An account object that answers each `/integration-event` only after `gate` is released. */
const heldForward = (gate: ReturnType<typeof hold>) => async (call: ObjectCall) => {
  if (call.path === '/integration-event') await gate.wait();
  return delivered(call);
};

const send = (t: GoogleChatWorld, event: Record<string, unknown>) => t.post(CONNECTION, INSTALL_PATHS.event, { body: googleChatForwardBody(event) });
const uninstall = (t: GoogleChatWorld, caller = ACCOUNT_A) => t.post(CONNECTION, INSTALL_PATHS.uninstall, { environmentId: null, revoke: true }, caller);

/** Ada is connected and has allowed Bo. */
async function connected(options: Parameters<typeof googleChatWorld>[0] = {}): Promise<GoogleChatWorld> {
  const t = googleChatWorld(options);
  await t.connect(ADA, 'Ada Lovelace', [BO]);
  t.accountCalls.length = 0;
  return t;
}

/** What a connection wrote about its messages: the ids it handled, the routes it noted and the routes that still name it. */
async function traces(t: GoogleChatWorld) {
  return {
    seen: t.rows(CONNECTION, 'seen_deliveries'),
    noted: t.rows(CONNECTION, 'chat_routes'),
    routes: [await t.route(`space-${SPACE}`), await t.route(`user-${BO}`)],
  };
}
const NO_TRACES = { seen: [], noted: [], routes: [null, null] };

describe('the end of a Google Chat connection (PAN-7794 WI-1)', () => {
  it('a mention or click on its way when the person disconnects leaves no id and no route', async () => {
    const gate = hold();
    const t = await connected({ account: heldForward(gate) });
    const events = [send(t, messageEvent(ADA)), send(t, messageEvent(BO)), send(t, clickEvent(BO, ADA))];
    await settle();
    expect(t.accountCalls).toHaveLength(3);
    let ended = false;
    const removal = uninstall(t).then((res) => { ended = true; return res; });
    await settle();
    expect(ended).toBe(false);
    expect((await send(t, messageEvent(ADA))).body).toEqual({ outcome: 'not_installed' });
    gate.release();
    expect((await Promise.all(events)).map((res) => res.body['outcome'])).toEqual(['forwarded', 'forwarded', 'forwarded']);
    expect((await removal).body).toMatchObject({ ok: true, removed: true });
    expect(await traces(t)).toEqual(NO_TRACES);
    expect(t.rows(CONNECTION, 'install')).toEqual([]);
  });

  it('a disconnect waits for a route that is being written, and clears it', async () => {
    const gate = hold();
    const t = await connected();
    t.intercept.object = async (call) => {
      if (call.path === '/route-set') await gate.wait();
      return null;
    };
    const event = send(t, messageEvent(ADA));
    await settle();
    let ended = false;
    const removal = uninstall(t).then((res) => { ended = true; return res; });
    await settle();
    expect(ended).toBe(false);
    gate.release();
    expect((await event).body['outcome']).toBe('forwarded');
    await removal;
    expect(await traces(t)).toEqual(NO_TRACES);
  });

  it('an event of a connection that was made again records nothing and writes no route', async () => {
    const gate = hold();
    const t = await connected({ account: heldForward(gate) });
    const event = send(t, messageEvent(ADA));
    await settle();
    t.clock.now += 1;
    await t.connect(ADA, 'Ada Lovelace');
    gate.release();
    expect((await event).body['outcome']).toBe('forwarded');
    expect(await traces(t)).toEqual(NO_TRACES);
  });

  /** Ada's connection with a handled message in a space of her own and one of Bo, so both kinds of route exist. */
  async function used(options: Parameters<typeof googleChatWorld>[0] = {}): Promise<GoogleChatWorld> {
    const t = await connected(options);
    await send(t, messageEvent(ADA));
    await send(t, messageEvent(BO));
    expect((await traces(t)).routes).toEqual([ADA, ADA]);
    t.clock.now += 1;
    return t;
  }

  it('a takeover clears the routes and the handled ids of the first account', async () => {
    const t = await used();
    await t.connect(ADA, 'Ada Lovelace', [], ACCOUNT_B);
    expect(await traces(t)).toEqual(NO_TRACES);
    expect(t.rows(CONNECTION, 'install')).toMatchObject([{ account_do_id: ACCOUNT_B }]);
  });

  it('a takeover clears them also when the new account cannot be told', async () => {
    const gate = hold();
    const t = await used({
      account: async (call) => {
        if (call.name !== ACCOUNT_B || call.path !== '/integration-installed') return delivered(call);
        await gate.wait();
        return jsonAnswer({}, 500);
      },
    });
    const takeover = expect(t.connect(ADA, 'Ada Lovelace', [], ACCOUNT_B)).rejects.toThrow('install answered 500');
    await settle();
    // The new connection is already active, so a mention can claim the space for it.
    expect((await send(t, messageEvent(ADA))).body['outcome']).toBe('forwarded');
    gate.release();
    await takeover;
    expect(await traces(t)).toEqual(NO_TRACES);
    expect(t.rows(CONNECTION, 'install')).toEqual([]);
  });

  it('a takeover that cannot tell the first account changes nothing', async () => {
    const t = await used({ account: (call) => (call.path === '/integration-removed' ? jsonAnswer({}, 500) : delivered(call)) });
    const before = await traces(t);
    await expect(t.connect(ADA, 'Ada Lovelace', [], ACCOUNT_B)).rejects.toThrow('install answered 500');
    expect(await traces(t)).toEqual(before);
    expect(t.rows(CONNECTION, 'install')).toMatchObject([{ account_do_id: ACCOUNT_A }]);
    expect(t.rows(CONNECTION, 'allowlist')).toMatchObject([{ user_id: BO }]);
    expect((await send(t, messageEvent(BO))).body['outcome']).toBe('forwarded');
  });
});
