/** PAN-7672 WI-4: a Google Chat connection's object and the route objects it writes. PAN-7717 WI-5: the 24-hour notice. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeDelegation } from '../../../../packages/contracts/src/factory-bridge.ts';
import { googleChatForwardBody } from '../../../../packages/contracts/src/google-chat.ts';
import { INSTALL_PATHS } from '../../../../services/connect/src/env.ts';
import {
  ACCOUNT_A, ACCOUNT_B, ADA, BO, chatServiceAccount, clickEvent, CY, ENV_1, googleChatApi, googleChatWorld, type GoogleChatWorld, jsonAnswer, messageEvent, NOW, SPACE,
} from './google-chat-harness.ts';

const CONNECTION = `google-chat:${ADA}`;

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => { logs.push(line); });
  return () => vi.restoreAllMocks();
});

/** A world in which Ada is connected and has allowed Bo. */
async function connected(options: Parameters<typeof googleChatWorld>[0] = {}): Promise<GoogleChatWorld> {
  const t = googleChatWorld(options);
  await t.connect(ADA, 'Ada Lovelace', [BO]);
  t.accountCalls.length = 0;
  return t;
}
const send = (t: GoogleChatWorld, event: Record<string, unknown>) => t.post(CONNECTION, INSTALL_PATHS.event, { body: googleChatForwardBody(event) });
const uninstall = (t: GoogleChatWorld, caller = ACCOUNT_A, environmentId: string | null = null) =>
  t.post(CONNECTION, INSTALL_PATHS.uninstall, { environmentId, revoke: true }, caller);

describe('a Google Chat connection (PAN-7672 WI-4)', () => {
  it('stores the person without a token and shows it to its own account only', async () => {
    const t = googleChatWorld();
    await t.connect(ADA, 'Ada Lovelace');
    expect(t.accountCalls).toEqual([{ name: ACCOUNT_A, path: '/integration-installed', body: { provider: 'google-chat', workspaceId: ADA, workspaceName: 'Ada Lovelace', environmentId: ENV_1, installedAt: NOW } }]);
    expect(t.rows(CONNECTION, 'install')).toMatchObject([{ app_user_id: 'app', access_ct: null, refresh_ct: null, access_expires_at: null }]);
    expect(await t.post(CONNECTION, INSTALL_PATHS.status, {}, ACCOUNT_A)).toEqual({
      status: 200,
      body: { provider: 'google-chat', workspaceId: ADA, workspaceName: 'Ada Lovelace', environmentId: ENV_1, status: 'active', installedAt: NOW, installer: { id: ADA, name: 'Ada Lovelace' }, allowlist: [] },
    });
    for (const path of [INSTALL_PATHS.status, INSTALL_PATHS.uninstall]) expect((await t.post(CONNECTION, path, { environmentId: null }, ACCOUNT_B)).status).toBe(404);
    expect((await t.post(CONNECTION, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A)).status).toBe(404);
  });

  it('sends one version 2 envelope with the stripped body to the machine', async () => {
    const t = await connected();
    const event = messageEvent(ADA);
    expect(await send(t, event)).toEqual({ status: 200, body: { outcome: 'forwarded', label: 'Studio', installerName: 'Ada Lovelace' } });
    expect(t.accountCalls).toHaveLength(1);
    expect(t.accountCalls[0]).toMatchObject({
      name: ACCOUNT_A, path: '/integration-event', body: { provider: 'google-chat', workspaceId: ADA, environmentId: ENV_1, sessionId: `8-${SPACE}-t_1`, kind: 'created' },
    });
    const [envelope] = t.envelopes();
    expect(envelope).toMatchObject({ v: 2, provider: 'google-chat', installationId: ADA, actorId: ADA, receivedAt: NOW, body: googleChatForwardBody(event) });
    expect(decodeDelegation(envelope, { provider: 'google-chat', installationId: ADA })).toMatchObject({ ok: true, command: { action: 'start', text: 'fix the login' } });

    await send(t, messageEvent(ADA, { dm: true, threadReply: true }));
    await send(t, clickEvent(BO, ADA));
    expect(t.accountCalls.map((c) => c.body['kind'])).toEqual(['created', 'prompted', 'prompted']);
  });

  it('says held for an offline machine, full and no_machine as the account object answers', async () => {
    const answers = [jsonAnswer({ delivered: false, label: 'Studio' }), jsonAnswer({ error: 'full', label: 'Studio' }, 429), jsonAnswer({ error: 'unknown_machine' }, 404)];
    const t = await connected({ account: (call) => (call.path === '/integration-event' ? answers.shift()! : jsonAnswer({ ok: true })) });
    expect((await send(t, messageEvent(ADA))).body).toMatchObject({ outcome: 'held', label: 'Studio' });
    expect((await send(t, messageEvent(ADA))).body).toMatchObject({ outcome: 'full', label: 'Studio' });
    expect((await send(t, messageEvent(ADA))).body).toEqual({ outcome: 'no_machine', installerName: 'Ada Lovelace' });
  });

  it('refuses a person it does not know, calls nobody and records nothing', async () => {
    const t = await connected();
    t.objectCalls.length = 0;
    expect(await send(t, messageEvent(CY))).toEqual({ status: 200, body: { outcome: 'refused', installerName: 'Ada Lovelace' } });
    expect([t.accountCalls, t.objectCalls, t.rows(CONNECTION, 'seen_deliveries')]).toEqual([[], [], []]);
    expect((await googleChatWorld().post(CONNECTION, INSTALL_PATHS.event, { body: googleChatForwardBody(messageEvent(ADA)) })).body).toEqual({ outcome: 'not_installed' });
  });

  it('sends a repeated message once, also when both arrive at the same moment', async () => {
    const t = await connected();
    const event = messageEvent(ADA);
    const both = await Promise.all([send(t, event), send(t, event)]);
    expect(both.map((r) => r.body['outcome']).sort()).toEqual(['duplicate', 'forwarded']);
    expect((await send(t, event)).body['outcome']).toBe('duplicate');
    expect(t.envelopes()).toHaveLength(1);
  });

  it('records nothing when the account object fails, so a repeat is sent again', async () => {
    const answers: Array<() => Response> = [() => jsonAnswer({}, 500), () => { throw new Error('gone'); }, () => jsonAnswer({ label: 'Studio' }), () => jsonAnswer({ delivered: true, label: 'Studio' })];
    const t = await connected({ account: (call) => (call.path === '/integration-event' ? answers.shift()!() : jsonAnswer({ ok: true })) });
    const event = messageEvent(ADA);
    for (let i = 0; i < 3; i++) expect((await send(t, event)).status).toBe(500);
    expect(t.rows(CONNECTION, 'seen_deliveries')).toEqual([]);
    expect((await send(t, event)).body['outcome']).toBe('forwarded');
  });

  it('answers 400 to a body that is not an event, and to a click on another connection\'s card', async () => {
    const t = await connected();
    for (const body of [{}, { body: 'x' }, { body: '{}' }, { body: googleChatForwardBody(clickEvent(ADA, BO)) }]) expect((await t.post(CONNECTION, INSTALL_PATHS.event, body)).status).toBe(400);
    expect(t.accountCalls).toEqual([]);
  });

  it('gives the connection to another overdeck.ai account and empties the allowlist', async () => {
    const t = await connected();
    await t.connect(ADA, 'Ada Lovelace', [], ACCOUNT_B);
    expect(t.accountCalls.map((c) => [c.name, c.path])).toEqual([[ACCOUNT_A, '/integration-removed'], [ACCOUNT_B, '/integration-installed']]);
    expect(t.rows(CONNECTION, 'allowlist')).toEqual([]);
    expect((await t.post(CONNECTION, INSTALL_PATHS.status, {}, ACCOUNT_A)).status).toBe(404);
    expect((await send(t, messageEvent(BO))).body['outcome']).toBe('refused');
  });

  it('keeps nothing when the account object could not be told of a new connection', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const t = googleChatWorld({
      account: async (call) => {
        if (call.path === '/integration-event') return jsonAnswer({ delivered: true, label: 'Studio' });
        reach();
        await held;
        return jsonAnswer({}, 500);
      },
    });
    const install = expect(t.connect(ADA, 'Ada Lovelace')).rejects.toThrow('install answered 500');
    await reached;
    expect((await send(t, messageEvent(ADA))).body['outcome']).toBe('forwarded');
    expect(await t.route(`space-${SPACE}`)).toBe(ADA);
    release();
    await install;
    for (const table of ['install', 'seen_deliveries', 'chat_routes']) expect(t.rows(CONNECTION, table), table).toEqual([]);
    expect(await t.route(`space-${SPACE}`)).toBeNull();
  });
});

describe('Google Chat routes (PAN-7672 D-7, D-8)', () => {
  it('claims a space for the connected person, and a colleague\'s direct messages for the connection they wrote to', async () => {
    const t = await connected();
    await send(t, messageEvent(BO));
    expect([await t.route(`space-${SPACE}`), await t.route(`user-${BO}`)]).toEqual([null, ADA]);
    await send(t, messageEvent(ADA));
    expect([await t.route(`space-${SPACE}`), await t.route(`user-${ADA}`)]).toEqual([ADA, null]);
  });

  it('writes no route for a direct message or a click', async () => {
    const t = await connected();
    t.objectCalls.length = 0;
    for (const event of [messageEvent(ADA, { dm: true }), messageEvent(BO, { dm: true }), clickEvent(ADA, ADA), clickEvent(BO, ADA)]) expect((await send(t, event)).body['outcome']).toBe('forwarded');
    expect(t.objectCalls).toEqual([]);
  });

  it('keeps the first connection of a space, and moves a colleague\'s route to the latest', async () => {
    const t = await connected();
    await t.connect(CY, 'Cy', [BO]);
    const sendToCy = (event: Record<string, unknown>) => t.post(`google-chat:${CY}`, INSTALL_PATHS.event, { body: googleChatForwardBody(event) });
    await send(t, messageEvent(ADA));
    await sendToCy(messageEvent(CY));
    expect(await t.route(`space-${SPACE}`)).toBe(ADA);
    await send(t, messageEvent(BO));
    await sendToCy(messageEvent(BO));
    expect(await t.route(`user-${BO}`)).toBe(CY);
    // Cy's end clears only the routes that name Cy.
    await t.post(`google-chat:${CY}`, INSTALL_PATHS.uninstall, { environmentId: null }, ACCOUNT_A);
    expect([await t.route(`space-${SPACE}`), await t.route(`user-${BO}`)]).toEqual([ADA, null]);
  });

  it('still forwards when the route call fails, and logs it', async () => {
    const t = await connected();
    for (const fail of [() => { throw new Error('unreachable'); }, () => jsonAnswer({}, 500)]) {
      t.intercept.object = fail;
      logs = [];
      expect((await send(t, messageEvent(ADA))).body['outcome']).toBe('forwarded');
      expect(logs.join('\n')).toContain('set_failed');
    }
  });

  it('deletes everything at the end, more than 50 routes included, also without the app\'s secrets', async () => {
    const t = await connected();
    const spaces = Array.from({ length: 53 }, (_, i) => `S${i}`);
    for (const space of spaces) await send(t, messageEvent(ADA, { space }));
    await send(t, messageEvent(BO));
    expect(t.rows(CONNECTION, 'chat_routes')).toHaveLength(54);
    expect((await uninstall(t, ACCOUNT_A, '00000000-0000-4000-8000-000000000002')).body).toEqual({ ok: true, removed: false });

    delete t.env.GOOGLE_CHAT_CLIENT_SECRET;
    expect(await t.post(CONNECTION, INSTALL_PATHS.status, {}, ACCOUNT_A)).toEqual({ status: 503, body: { error: 'integration_not_configured' } });
    expect((await uninstall(t)).body).toEqual({ ok: true, removed: true, installedAt: NOW });
    for (const table of ['install', 'allowlist', 'seen_deliveries', 'chat_routes', 'chat_spaces', 'chat_people']) expect(t.rows(CONNECTION, table), table).toEqual([]);
    for (const route of [...spaces.map((space) => `space-${space}`), `user-${BO}`]) expect(await t.route(route), route).toBeNull();
  });

  it('ends also when a route cannot be cleared, and keeps a connection made meanwhile', async () => {
    const t = await connected();
    await send(t, messageEvent(ADA));
    let reconnect: Promise<void> | undefined;
    t.intercept.object = (call) => {
      if (call.path !== '/route-clear') return null;
      t.clock.now += 1;
      // Not awaited here: a connect waits until the disconnect is done.
      reconnect = t.connect(ADA, 'Ada Lovelace', [], ACCOUNT_B);
      throw new Error('unreachable');
    };
    expect((await uninstall(t)).body).toEqual({ ok: true, removed: true, installedAt: NOW });
    await reconnect;
    expect(t.rows(CONNECTION, 'install')).toMatchObject([{ account_do_id: ACCOUNT_B }]);
    t.intercept.object = null;
    expect((await uninstall(t, ACCOUNT_B)).body).toEqual({ ok: true, removed: true, installedAt: NOW + 1 });
    expect(t.rows(CONNECTION, 'install')).toEqual([]);
  });

  it('forgets one route when Overdeck left the space, and refuses a malformed name', async () => {
    const t = await connected();
    await send(t, messageEvent(ADA));
    expect((await t.post(CONNECTION, '/route-gone', { name: `space-${SPACE}` })).status).toBe(200);
    expect(t.rows(CONNECTION, 'chat_routes')).toEqual([]);
    expect((await t.post(CONNECTION, '/route-gone', { name: 'space-' })).status).toBe(400);
    const route = `google-chat-route:space-${SPACE}`;
    expect((await t.post(route, '/route-set', { install: 'x y' })).status).toBe(400);
    await t.post(route, '/route-clear', { install: null });
    expect(await t.route(`space-${SPACE}`)).toBeNull();
  });
});

describe('the 24-hour notice (PAN-7717 WI-5)', () => {
  const NOTICE = 'Studio did not reconnect within 24 hours, so nothing ran. Ask again once it is online.';
  let serviceAccount = '';
  beforeAll(async () => { serviceAccount = await chatServiceAccount(); });
  let google: ReturnType<typeof googleChatApi>;
  beforeEach(() => { google = googleChatApi(); });
  afterEach(() => {
    vi.useRealTimers();
    expect(google.unexpected).toEqual([]);
  });

  const withGoogle = () => connected({ fetch: google.fetch, env: { GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: serviceAccount } });
  const expire = (t: GoogleChatWorld, { sessionId = `8-${SPACE}-t_1`, label = 'Studio' as unknown, caller = ACCOUNT_A } = {}) =>
    t.post(CONNECTION, INSTALL_PATHS.expired, { sessionId, label }, caller);
  const outcome = (value: string) => ({ status: 200, body: { outcome: value } });

  /** Answers 429 to the first `times` posts and keeps the id of every post. */
  function busy(times: number) {
    const ids: Array<string | null> = [];
    const first = new Promise<void>((resolve) => {
      google.intercept.answer = (_method, _path, url) => {
        ids.push(url.searchParams.get('requestId'));
        resolve();
        return ids.length <= times ? jsonAnswer({ error: { code: 429 } }, 429) : null;
      };
    });
    return { ids, first };
  }
  /** Lets everything that waits for no timer finish; setImmediate is not faked. */
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

  it('names the machine in the thread that asked', async () => {
    const t = await withGoogle();
    await send(t, messageEvent(ADA));
    await send(t, messageEvent(BO, { dm: true }));
    expect(await expire(t, { sessionId: String(t.accountCalls[0]?.body['sessionId']) })).toEqual(outcome('posted'));
    expect(await expire(t, { sessionId: `7-DM-${BO}-t_1` })).toEqual(outcome('posted'));
    expect(google.messages().map((m) => [m.space, m.body['text'], m.body['thread'], m.body['privateMessageViewer']])).toEqual([
      [SPACE, NOTICE, { name: `spaces/${SPACE}/threads/t_1` }, undefined],
      [`DM-${BO}`, NOTICE, { name: `spaces/DM-${BO}/threads/t_1` }, undefined],
    ]);
  });

  it('writes the label without markup', async () => {
    const t = await withGoogle();
    await send(t, messageEvent(ADA));
    await expire(t, { label: '[*Stu_dio*](https://x.test) <users/all>\\`~' });
    await expire(t, { label: null });
    expect(google.messages().map((m) => String(m.body['text']).split(' did not')[0])).toEqual(['Studio(https://x.test) users/all', 'The target machine']);
  });

  it.each([[1, 'posted'], [2, 'not_posted']])('tries once more after 1 second, with the same id: %i times 429 is %s', async (times, expected) => {
    const t = await withGoogle();
    await send(t, messageEvent(ADA));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { ids, first } = busy(times);
    const answer = expire(t);
    await first;
    await settle();
    await vi.advanceTimersByTimeAsync(999);
    await settle();
    expect(ids).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await answer).toEqual(outcome(expected));
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(ids[1]).toBe(ids[0]);
  });

  it('asks Google nothing for a space that is gone, a person who is no longer allowed, or another account', async () => {
    const t = await withGoogle();
    await send(t, messageEvent(ADA));
    await send(t, messageEvent(BO, { dm: true }));
    await t.post(CONNECTION, '/route-gone', { name: `space-${SPACE}` });
    await t.post(CONNECTION, INSTALL_PATHS.allowlist, { add: [], remove: [BO] }, ACCOUNT_A);
    expect(await expire(t)).toEqual(outcome('not_posted'));
    expect(await expire(t, { sessionId: `7-DM-${BO}-t_1` })).toEqual(outcome('not_posted'));
    expect(await expire(t, { caller: ACCOUNT_B })).toEqual(outcome('not_installed'));
    expect((await expire(t, { sessionId: 'x' })).status).toBe(400);
    expect(google.requests).toEqual([]);
  });

  it('says not_posted when Google refuses, and forgets a space it was removed from', async () => {
    const t = await withGoogle();
    await send(t, messageEvent(ADA));
    google.intercept.answer = () => jsonAnswer({ error: { code: 500 } }, 500);
    expect(await expire(t)).toEqual(outcome('not_posted'));
    google.intercept.answer = () => jsonAnswer({ error: { code: 403 } }, 403);
    expect(await expire(t)).toEqual(outcome('not_posted'));
    expect(t.rows(CONNECTION, 'chat_spaces')).toEqual([]);
  });
});
