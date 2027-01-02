/** PAN-7717 WI-4: who may make which Google Chat call, and the connection's own list of spaces. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationChatCall } from '../../../../packages/contracts/src/connect.ts';
import { googleChatForwardBody } from '../../../../packages/contracts/src/google-chat.ts';
import { INSTALL_PATHS } from '../../../../services/connect/src/env.ts';
import {
  ACCOUNT_A, ACCOUNT_B, ADA, BO, CHAT_TOKEN, chatServiceAccount, clickEvent, CY, ENV_1, googleChatApi, googleChatWorld, jsonAnswer, messageEvent, SPACE,
} from './google-chat-harness.ts';

type Json = Record<string, unknown>;
const ENV_2 = '00000000-0000-4000-8000-000000000002';
const SECRET_TEXT = 'the release is out';

let serviceAccount = '';
beforeAll(async () => { serviceAccount = await chatServiceAccount(); });

let logs: string[] = [];
let google: ReturnType<typeof googleChatApi>;
beforeEach(() => {
  logs = [];
  google = googleChatApi();
  vi.spyOn(console, 'log').mockImplementation((line: string) => { logs.push(line); });
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(google.unexpected).toEqual([]);
});

/** A world with Google in it, in which Ada is connected and has allowed Bo. */
async function connected(options: Parameters<typeof googleChatWorld>[0] = {}) {
  const t = googleChatWorld({ ...options, fetch: google.fetch, env: { GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: serviceAccount, ...options.env } });
  await t.connect(ADA, 'Ada Lovelace', [BO]);
  return {
    ...t,
    send: (event: Json, to = ADA) => t.post(`google-chat:${to}`, INSTALL_PATHS.event, { body: googleChatForwardBody(event) }),
    chat: (call: IntegrationChatCall, { from = ADA, environmentId = ENV_1, caller = ACCOUNT_A } = {}) =>
      t.post(`google-chat:${from}`, INSTALL_PATHS.chat, { environmentId, call }, caller),
    allow: (add: string[], remove: string[]) =>
      t.post(`google-chat:${ADA}`, INSTALL_PATHS.allowlist, { add: add.map((id) => ({ id, name: `Person ${id}` })), remove }, ACCOUNT_A),
    listed: async () => ((await t.post(`google-chat:${ADA}`, INSTALL_PATHS.chat, { environmentId: ENV_1, call: { op: 'spaces' } }, ACCOUNT_A)).body['answer'] as { spaces: Json[] }).spaces,
  };
}

const text = (value = SECRET_TEXT) => ({ kind: 'text', text: value }) as const;
const post = (over: Partial<Extract<IntegrationChatCall, { op: 'post' }>> = {}): IntegrationChatCall =>
  ({ op: 'post', postId: 'p1', space: SPACE, thread: 't_1', viewer: null, message: text(), ...over });
const update = (over: Partial<Extract<IntegrationChatCall, { op: 'update' }>> = {}): IntegrationChatCall =>
  ({ op: 'update', postId: 'p1', space: SPACE, message: text('changed'), ...over });
const people = (space = SPACE): IntegrationChatCall => ({ op: 'people', space, page: null });
const react = (over: Partial<Extract<IntegrationChatCall, { op: 'react' }>> = {}): IntegrationChatCall => ({ op: 'react', space: SPACE, message: 'x.y', mark: 'seen', ...over });
const remove = (over: Partial<Extract<IntegrationChatCall, { op: 'delete' }>> = {}): IntegrationChatCall => ({ op: 'delete', postId: 'p1', space: SPACE, ...over });
const direct = (person: string): IntegrationChatCall => ({ op: 'direct', person });
const ok = (answer: Json) => ({ status: 200, body: { ok: true, answer } });
const no = (error: string, retryAfterSeconds: number | null = null) => ({ status: 200, body: { ok: false, error, retryAfterSeconds } });
const failure = (status: number, error: Json = {}) => () => Response.json({ error: { code: status, ...error } }, { status });

describe('calls a machine may make (PAN-7717 WI-4)', () => {
  it('posts, updates and lists people in a space that sent an event', async () => {
    const t = await connected();
    await t.send(messageEvent(ADA));
    expect(await t.chat(post())).toEqual(ok({ op: 'post', thread: 't_1' }));
    expect(google.messages()).toMatchObject([{ space: SPACE, body: { text: SECRET_TEXT, thread: { name: `spaces/${SPACE}/threads/t_1` } } }]);
    expect(await t.chat(update())).toEqual(ok({ op: 'update' }));
    expect(google.messages()).toMatchObject([{ body: { text: 'changed' } }]);
    expect(await t.chat(people())).toEqual(ok({ op: 'people', people: [{ id: BO, name: `Person ${BO}` }], nextPage: 'more' }));
  });

  it('deletes its own message, once (PAN-8484)', async () => {
    const t = await connected();
    await t.send(messageEvent(ADA));
    await t.chat(post());
    await t.chat(post({ postId: 'p2' }));
    expect(await t.chat(remove())).toEqual(ok({ op: 'delete' }));
    expect(google.messages()).toHaveLength(1);
    expect(await t.chat(remove())).toEqual(no('unknown_message'));
    expect(google.messages()).toHaveLength(1);
  });

  it('posts one message for a repeated postId', async () => {
    const t = await connected();
    await t.send(messageEvent(ADA));
    expect([await t.chat(post()), await t.chat(post())]).toEqual([ok({ op: 'post', thread: 't_1' }), ok({ op: 'post', thread: 't_1' })]);
    expect(google.messages()).toHaveLength(1);
  });

  it('lets the machine answer before the forward of the event has returned (D-5)', async () => {
    const early: unknown[] = [];
    const t = await connected({
      account: async (call) => {
        if (call.path !== '/integration-event') return jsonAnswer({ ok: true });
        early.push(await t.chat(post()));
        return jsonAnswer({}, 500);
      },
    });
    expect((await t.send(messageEvent(ADA))).status).toBe(500);
    expect(early).toEqual([ok({ op: 'post', thread: 't_1' })]);
    // The space stays when the forward fails.
    expect(await t.listed()).toHaveLength(1);
  });

  it('leaves another connection\'s message in a shared space alone', async () => {
    const t = await connected();
    await t.connect(CY, 'Cy');
    await t.send(messageEvent(ADA));
    await t.send(messageEvent(CY), CY);
    await t.chat(post({ message: text('of Ada') }));
    for (const call of [update(), remove()]) expect(await t.chat(call, { from: CY })).toEqual(no('unknown_message'));
    expect(await t.chat(post({ message: text('of Cy') }), { from: CY })).toEqual(ok({ op: 'post', thread: 't_1' }));
    await t.chat(update(), { from: CY });
    expect(google.messages().map((m) => m.body['text'])).toEqual(['of Ada', 'changed']);
  });

  it('sends a private message to the connected person and to somebody who is allowed', async () => {
    const t = await connected();
    await t.send(messageEvent(ADA));
    for (const viewer of [ADA, BO]) expect((await t.chat(post({ postId: viewer, viewer }))).body['ok']).toBe(true);
    expect(google.messages().map((m) => m.body['privateMessageViewer'])).toEqual([{ name: `users/${ADA}` }, { name: `users/${BO}` }]);
  });

  it('opens the direct messages of the connected person, and of a colleague who has written', async () => {
    const t = await connected();
    expect(await t.chat(direct(ADA))).toEqual(ok({ op: 'direct', space: `DM-${ADA}` }));
    await t.send(clickEvent(BO, ADA));
    expect(await t.chat(direct(BO))).toEqual(ok({ op: 'direct', space: `DM-${BO}` }));
    expect((await t.chat(post({ space: `DM-${BO}`, thread: null }))).body['ok']).toBe(true);
    expect(await t.listed()).toEqual([{ space: `DM-${ADA}`, name: null, direct: true }, { space: `DM-${BO}`, name: null, direct: true }]);

    google.intercept.answer = failure(404);
    expect(await t.chat(direct(ADA))).toEqual(ok({ op: 'direct', space: null }));
    expect(await t.listed()).toHaveLength(2);
  });

  it('does not store the space of a connection that ended while Google answered', async () => {
    const t = await connected();
    // The end waits for the call (PAN-8329), so the call must not wait for the end.
    let takeover: Promise<void> | undefined;
    google.intercept.answer = () => {
      t.clock.now += 1;
      takeover ??= t.connect(ADA, 'Ada Lovelace', [], ACCOUNT_B);
      return null;
    };
    await t.chat(direct(ADA));
    await takeover;
    expect(t.rows(`google-chat:${ADA}`, 'install')).toMatchObject([{ account_do_id: ACCOUNT_B }]);
    expect(t.rows(`google-chat:${ADA}`, 'chat_spaces')).toEqual([]);
  });
});

describe('calls that are refused before any request (PAN-7717 D-1)', () => {
  it('refuses another account and another machine', async () => {
    const t = await connected();
    await t.send(messageEvent(ADA));
    for (const call of [post(), { op: 'spaces' } as const]) {
      expect(await t.chat(call, { caller: ACCOUNT_B })).toEqual({ status: 404, body: { error: 'unknown_install' } });
      expect(await t.chat(call, { environmentId: ENV_2 })).toEqual({ status: 403, body: { error: 'not_target_machine' } });
    }
    expect(google.requests).toEqual([]);
  });

  it('refuses a space that sent no event, one whose event was refused, and one known from a click only', async () => {
    const t = await connected();
    expect((await t.send(messageEvent(CY))).body['outcome']).toBe('refused');
    await t.send(clickEvent(BO, ADA));
    for (const call of [post(), update(), remove(), people()]) expect(await t.chat(call), call.op).toEqual(no('unknown_space'));
    expect(await t.listed()).toEqual([]);
    expect(google.requests).toEqual([]);
  });

  it('refuses a reader who is not allowed, and a direct message once its person is not', async () => {
    const t = await connected();
    await t.send(messageEvent(ADA));
    await t.send(messageEvent(BO, { dm: true }));
    expect(await t.chat(post({ viewer: CY }))).toEqual(no('not_allowed'));
    await t.allow([], [BO]);
    for (const call of [post({ viewer: BO }), post({ space: `DM-${BO}` }), update({ space: `DM-${BO}` }), remove({ space: `DM-${BO}` }), people(`DM-${BO}`), direct(BO)]) expect(await t.chat(call), JSON.stringify(call)).toEqual(no('not_allowed'));
    expect(google.requests).toEqual([]);
    await t.allow([BO], []);
    expect((await t.chat(post({ space: `DM-${BO}`, thread: null }))).body['ok']).toBe(true);
  });

  it('refuses direct messages to somebody who is allowed but never wrote (D-7)', async () => {
    const t = await connected();
    await t.allow([CY], []);
    expect(await t.chat(direct(CY))).toEqual(no('not_allowed'));
    expect(await t.chat(direct('1009'))).toEqual(no('not_allowed'));
    expect(google.requests).toEqual([]);
  });

  it('answers try_later above the limit, which counts per connection, and lists spaces without it', async () => {
    const keys: string[] = [];
    const t = await connected({ env: { INTEGRATION_LIMIT: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: false }; } } } });
    await t.send(messageEvent(ADA));
    expect(await t.chat(post({ space: 'other' }))).toEqual(no('unknown_space'));
    expect(await t.chat(post())).toEqual(no('try_later', 60));
    expect(await t.listed()).toHaveLength(1);
    expect(keys).toEqual([`google-chat-call:${ADA}`]);
    expect(google.requests).toEqual([]);
  });

  it('answers 400 to a call that does not decode', async () => {
    const t = await connected();
    expect((await t.chat({ op: 'raw' } as unknown as IntegrationChatCall)).status).toBe(400);
  });
});

describe('what an answer of Google means (PAN-7717 D-8)', () => {
  const PROJECT = { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com' }] };

  it.each<[string, IntegrationChatCall, number]>([
    ['post 403', post(), 403], ['post 404', post(), 404], ['people 403', people(), 403], ['people 404', people(), 404],
  ])('removes the space after %s', async (_name, call, status) => {
    const t = await connected();
    await t.send(messageEvent(ADA));
    google.intercept.answer = failure(status);
    expect(await t.chat(call)).toEqual(no('unknown_space'));
    expect(await t.listed()).toEqual([]);
    const before = google.requests.length;
    expect(await t.chat(call)).toEqual(no('unknown_space'));
    expect(google.requests).toHaveLength(before);
  });

  it.each<[string, IntegrationChatCall, () => Response, { status: number; body: Json }]>([
    ['update 403', update(), failure(403), no('refused')],
    ['update 404', update(), failure(404), no('unknown_message')],
    ['delete 403', remove(), failure(403), no('refused')],
    ['delete 404', remove(), failure(404), no('unknown_message')],
    ['a private post 403', post({ viewer: BO }), failure(403), no('refused')],
    ['a private post 404', post({ viewer: BO }), failure(404), no('refused')],
    ['direct 403', direct(ADA), failure(403), no('refused')],
    ['400', post(), failure(400), no('refused')],
    ['429', post(), failure(429), no('try_later', 2)],
    ['500', post(), failure(500), { status: 502, body: { error: 'upstream_unavailable' } }],
    ['401', post(), failure(401), { status: 502, body: { error: 'upstream_unavailable' } }],
    ['a 403 about our own project', post(), failure(403, PROJECT), { status: 502, body: { error: 'upstream_unavailable' } }],
  ])('keeps the space after %s', async (_name, call, answer, expected) => {
    const t = await connected();
    await t.send(messageEvent(ADA));
    google.intercept.answer = answer;
    expect(await t.chat(call)).toEqual(expected);
    expect(await t.listed()).toHaveLength(1);
  });

  it('keeps a space that sent an event while Google was refusing', async () => {
    const t = await connected();
    await t.send(messageEvent(ADA));
    google.intercept.answer = async () => {
      t.clock.now += 1;
      await t.send(messageEvent(ADA));
      return failure(403)();
    };
    expect(await t.chat(post())).toEqual(no('unknown_space'));
    expect(await t.listed()).toHaveLength(1);
  });
});

describe('a reaction (PAN-8485)', () => {
  it('is one request for a space on the list, and none for another', async () => {
    const t = await connected();
    await t.send(messageEvent(ADA));
    expect(await t.chat(react())).toEqual(ok({ op: 'react' }));
    expect(google.requests.at(-1)).toBe(`POST spaces/${SPACE}/messages/x.y/reactions`);
    const before = google.requests.length;
    expect(await t.chat(react({ space: 'other' }))).toEqual(no('unknown_space'));
    expect((await t.chat(react({ message: 'a/b' }))).status).toBe(400);
    expect(google.requests).toHaveLength(before);
  });

  it.each([403, 404, 400, 401, 500])('that Google answers with %s is refused, and the space stays on the list', async (status) => {
    const t = await connected();
    await t.send(messageEvent(ADA));
    google.intercept.answer = failure(status);
    expect(await t.chat(react())).toEqual(no('refused'));
    google.intercept.answer = null;
    expect((await t.chat(post())).body['ok']).toBe(true);
  });

  it('counts by itself at the limiter, and waits when Google says so', async () => {
    const keys: string[] = [];
    const t = await connected({ env: { INTEGRATION_LIMIT: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } } });
    await t.send(messageEvent(ADA));
    google.intercept.answer = failure(429);
    expect(await t.chat(react())).toEqual(no('try_later', 2));
    expect(keys).toEqual([`google-chat-react:${ADA}`]);
  });
});

describe('the list of spaces (PAN-7717 D-4)', () => {
  const named = (space: string, displayName?: string) => {
    const event = messageEvent(ADA, { space });
    Object.assign(((event['chat'] as Json)['messagePayload'] as Json)['space'] as Json, { displayName });
    return event;
  };

  it('is newest first, cleans names and keeps one that a later event does not bring', async () => {
    const t = await connected();
    await t.send(named('S1', ' Team\u0007 one '));
    t.clock.now += 1;
    await t.send(messageEvent(BO, { dm: true }));
    t.clock.now += 1;
    await t.send(named('S2'));
    expect(await t.listed()).toEqual([{ space: 'S2', name: null, direct: false }, { space: `DM-${BO}`, name: null, direct: true }, { space: 'S1', name: 'Team one', direct: false }]);
    t.clock.now += 1;
    await t.send(named('S1'));
    expect((await t.listed())[0]).toEqual({ space: 'S1', name: 'Team one', direct: false });
    expect(google.requests).toEqual([]);
  });

  it('answers at most 500', async () => {
    const t = await connected();
    for (let i = 0; i < 501; i++) await t.send(messageEvent(BO, { space: `S${i}` }));
    expect(await t.listed()).toHaveLength(500);
  });

  it('loses a space that Overdeck left, and everything to another account', async () => {
    const t = await connected();
    await t.send(named('S1'));
    await t.send(named('S2'));
    await t.send(messageEvent(BO));
    await t.post(`google-chat:${ADA}`, '/route-gone', { name: 'space-S1' });
    expect((await t.listed()).map((s) => s['space'])).toEqual([SPACE, 'S2']);
    await t.connect(ADA, 'Ada Lovelace', [BO]);
    expect(await t.listed()).toHaveLength(2);
    await t.connect(ADA, 'Ada Lovelace', [BO], ACCOUNT_B);
    for (const table of ['chat_spaces', 'chat_people']) expect(t.rows(`google-chat:${ADA}`, table), table).toEqual([]);
  });
});

it('stores and logs neither the text, the token nor the key (PAN-7717 NFR-1)', async () => {
  const t = await connected();
  await t.send(messageEvent(ADA));
  await t.chat(post());
  await t.chat(update({ message: text(SECRET_TEXT) }));
  google.intercept.answer = failure(400, { message: SECRET_TEXT });
  await t.chat(post({ postId: 'p2' }));
  const key = (JSON.parse(serviceAccount) as { private_key: string }).private_key;
  for (const needle of [SECRET_TEXT, CHAT_TOKEN, key]) {
    expect(t.stored()).not.toContain(needle);
    expect(logs.join('\n')).not.toContain(needle);
  }
  expect(logs.filter((line) => line.includes('google-chat-post'))).toHaveLength(2);
});
