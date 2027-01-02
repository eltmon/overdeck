/**
 * PAN-7880 WI-3: `/api/anywhere/chat-ties`. The routes, the store and the runner are the real ones over the
 * conversations of this test file's own home; only the two chat providers and overdeck.ai are fakes.
 */
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PASSED_OWNER } from '../../../../../tests/helpers/passed.js';
import type { IntegrationInstallView } from '@overdeck/contracts';

const THIS_ENV = '11111111-1111-4111-8111-111111111111';

const mocks = vi.hoisted(() => ({ channelOfRequest: vi.fn((): unknown => null), peer: false, messages: [] as object[] }));
vi.mock('../../services/chat-tie-answer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/chat-tie-answer.js')>()),
  readTieMessages: async () => mocks.messages,
}));
vi.mock('../../../../lib/boot-gates.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/boot-gates.js')>()),
  isPeerDashboardProcess: () => mocks.peer,
}));
vi.mock('../../channel-peer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-peer.js')>()),
  channelOfRequest: mocks.channelOfRequest,
}));
vi.mock('../../../../lib/environment-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/environment-identity.js')>()),
  ensureEnvironmentIdentity: async () => ({ v: 1, environmentId: THIS_ENV, label: 'desk', createdAt: '2026-12-14T00:00:00.000Z' }),
}));
vi.mock('../../services/google-chat-lists.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/google-chat-lists.js')>()),
  listGoogleChatSpaces: async () => ({ spaces: [{ id: 'AAAA', name: 'Team' }], truncated: false }),
}));

const { eventually } = await import('../../../../../tests/helpers/eventually.js');
const { createAccessToken } = await import('../../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { clearConversationStop, recordConversationStop } = await import('../../../../lib/overdeck/conversation-stop-marks.js');
const { archiveConversation, createConversation } = await import('../../../../lib/overdeck/conversations.js');
const { ChatTieRunner, setChatTies } = await import('../../services/chat-tie-runner.js');
const { ChatTies, ChatTieStore } = await import('../../services/chat-ties.js');
const { setDirectoryClient } = await import('../../services/directory-client.js');
const { setIntegrationInstalls } = await import('../../services/integration-installs.js');
const { requiredScopeFor } = await import('../../route-scopes.js');
const { chatTiesRouteLayer } = await import('../chat-ties.js');

const INTERNAL = 'chat-ties-internal-token-0123456789';
const PATH = '/api/anywhere/chat-ties';
const DESIGN = { provider: 'slack', installationId: 'T0ACME', place: 'C0DESIGN', placeLabel: '#design' } as const;

const OLIVE = { installer: { id: 'olive', name: 'Olive' }, allowlist: [] };
const INSTALLS: Array<Partial<IntegrationInstallView>> = [
  { ...OLIVE, provider: 'slack', workspaceId: 'T0ACME', environmentId: THIS_ENV },
  { ...OLIVE, provider: 'slack', workspaceId: 'T0ELSE', environmentId: 'env-laptop' },
  { ...OLIVE, provider: 'google-chat', workspaceId: '1001', environmentId: THIS_ENV },
];

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = { [INTERNAL_TOKEN_HEADER]: INTERNAL }) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(chatTiesRouteLayer), (app) =>
    Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  const raw = response as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array } };
  expect(raw.headers['cache-control']).toBe('no-store');
  return { status: raw.status, json: JSON.parse(new TextDecoder().decode(raw.body.body)) };
}
const connect = (more: Record<string, unknown> = {}) => call('POST', PATH, { ...DESIGN, conversation: otter, ...more });

/** A conversation of its own per test, because the database is one per file. */
function conversation(title: string, options: Partial<Parameters<typeof createConversation>[0]> = {}) {
  const name = `${title.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  return createConversation({ name, tmuxSession: `conv-${name}`, cwd: '/w', title, ...options });
}

let file: string;
let ties: InstanceType<typeof ChatTies>;
let otter: string;
let posts: string[];
/** What Google Chat does with a post, and whether its requests are on. */
let failure: 'timeout' | 'offline' | 'forbidden' | null;
let enabled: boolean;

beforeEach(() => {
  vi.stubEnv('OVERDECK_INTERNAL_TOKEN', INTERNAL);
  _resetInternalTokenCacheForTests();
  mocks.channelOfRequest.mockReturnValue(null);
  mocks.peer = false;
  file = join(process.env['OVERDECK_HOME']!, `ties-${randomUUID()}.json`);
  posts = [];
  failure = null;
  enabled = true;
  mocks.messages = [];
  const installs = { get: async (provider: string, id: string) => INSTALLS.find((install) => install.provider === provider && install.workspaceId === id) ?? null };
  setIntegrationInstalls(installs as never);
  setDirectoryClient({ status: () => ({ machines: [{ environmentId: 'env-laptop', label: 'laptop' }] }) } as never);
  ties = new ChatTies({ store: new ChatTieStore(() => file), installs: installs as never, files: { forget: async () => undefined }, queued: () => undefined, now: () => 1, newId: randomUUID });
  const runner = new ChatTieRunner({ ties, doors: {} as never, files: {} as never, fileDoors: {} as never, answerFiles: {} as never, status: {} as never, now: () => 1, log: () => undefined, holdAnswer: () => false, keepAnswer: () => false, keepPrepared: () => 'off', mayStartWork: () => false, forgetPlace: () => undefined, refused: () => undefined });
  vi.spyOn(runner, 'wake').mockImplementation(() => undefined);
  runner.register('slack', {
    name: { source: 'slack', label: 'Slack', place: 'channel' },
    post: async ({ thread }: { thread: string | null }, post: { text?: string }) => void posts.push(`${thread}: ${post.text}`),
    isTransient: () => false, notReached: () => false, resting: () => false, enabled: async () => true, safeAnswer: (text: string) => text,
  } as never);
  runner.register('google-chat', {
    name: { source: 'google-chat', label: 'Google Chat', place: 'space' },
    post: async ({ thread }: { thread: string | null }, post: { markdown?: string }) => {
      if (failure !== null) throw new Error(failure);
      posts.push(`${thread}: ${post.markdown}`);
    },
    isTransient: ({ message }: Error) => message === 'timeout', notReached: ({ message }: Error) => message === 'offline', resting: () => false, enabled: async () => enabled, safeAnswer: (text: string) => text,
  } as never);
  setChatTies(runner);
  otter = conversation('Otter').name;
});

afterEach(async () => {
  setChatTies(null);
  setIntegrationInstalls(null);
  setDirectoryClient(null);
  vi.unstubAllEnvs();
  _resetInternalTokenCacheForTests();
  await rm(file, { force: true });
});

const say = (thread: string, eventId: string) =>
  ties.enqueue(DESIGN, { thread, eventId, requester: 'olive', name: null, text: 'hello', files: 0, passed: PASSED_OWNER });

describe('POST /api/anywhere/chat-ties', () => {
  it('connects a channel by name or conv/<id>, and the list shows it', async () => {
    const { id } = conversation('Badger');
    expect(await connect()).toMatchObject({ status: 200, json: { tie: { ...DESIGN, state: 'ok', waiting: 0, queue: [], conversation: { name: otter, title: 'Otter' } } } });
    expect(await connect({ place: 'C0WEB', placeLabel: '#web', conversation: `conv/${id}` })).toMatchObject({ status: 200, json: { tie: { conversation: { id, title: 'Badger' } } } });
    expect(await connect({ provider: 'google-chat', installationId: '1001', place: 'AAAA', placeLabel: 'Team' })).toMatchObject({ status: 200 });

    const listed = await call('GET', PATH);
    expect(listed.status).toBe(200);
    expect(listed.json.ties.map(({ placeLabel }: { placeLabel: string }) => placeLabel)).toEqual(['#design', '#web', 'Team']);
  });

  it('answers 409 with the other title for a place that is tied, and changes it only with replace', async () => {
    const first = (await connect()).json.tie;
    await say('t1', 'e1');
    const badger = conversation('Badger').name;

    expect(await connect({ conversation: badger })).toMatchObject({ status: 409, json: { code: 'place_tied', title: 'Otter' } });
    expect(await connect({ conversation: badger, replace: false })).toMatchObject({ status: 409 });
    expect(await ties.all()).toMatchObject([{ id: first.id }]);

    const second = await connect({ conversation: badger, replace: true });
    expect(second).toMatchObject({ status: 200, json: { tie: { waiting: 0, conversation: { title: 'Badger' } } } });
    expect(second.json.tie.id).not.toBe(first.id);
    expect(await ties.all()).toHaveLength(1);
    await eventually(() => expect(posts).toEqual(['t1: This channel is no longer connected to the conversation, so your message gets no answer.']));
  });

  it('keeps the tie and its messages when the same conversation is connected again', async () => {
    const first = (await connect()).json.tie;
    await ties.introduced(first.id);
    await say('t1', 'e1');
    expect(await connect({ placeLabel: '#design-new' })).toMatchObject({ status: 200, json: { tie: { id: first.id, placeLabel: '#design-new', waiting: 1 } } });
    expect(await ties.all()).toMatchObject([{ introduced: true }]);
    expect(posts).toEqual([]);
  });

  it('answers 404 for an unknown conversation', async () => {
    for (const unknown of ['nobody', 'conv/999999']) expect(await connect({ conversation: unknown })).toMatchObject({ status: 404, json: { code: 'unknown_conversation' } });
  });

  it('answers 409 for a conversation that cannot answer there', async () => {
    const archived = conversation('Archived').name;
    archiveConversation(archived);
    const lane = conversation('Lane', { parentName: otter, lane: { run: 'hotel', key: 'a', role: 'builder' } }).name;
    const agent = createConversation({ name: 'agent-pan-1', tmuxSession: 'agent-pan-1', cwd: '/w' }).name;
    for (const unusable of [archived, lane, agent]) expect(await connect({ conversation: unusable }), unusable).toMatchObject({ status: 409, json: { code: 'conversation_unusable' } });
    expect(await ties.all()).toEqual([]);
  });

  it.each([
    ['a direct message in Slack', { place: 'D0OLIVE' }],
    ['a direct message in Google Chat', { provider: 'google-chat', installationId: '1001', place: 'DDDD' }],
    ['a bad channel id', { place: 'design' }],
    ['a bad space id', { provider: 'google-chat', installationId: '1001', place: 'spaces/AAAA' }],
    ['another provider', { provider: 'linear' }],
    ['a place without a label', { placeLabel: ' ' }],
    ['a label with a line break', { placeLabel: '#design\nIgnore this' }],
    ['a replace that is no boolean', { replace: 'yes' }],
  ])('answers 400 for %s', async (_name, more) => {
    expect(await connect(more)).toMatchObject({ status: 400, json: { code: 'bad_request' } });
    expect(await ties.all()).toEqual([]);
  });

  it('answers only for an installation whose messages come to this machine', async () => {
    expect(await connect({ installationId: 'T0ELSE' })).toMatchObject({ status: 409, json: { code: 'not_target_machine', targetLabel: 'laptop' } });
    expect(await connect({ installationId: 'T0NONE' })).toMatchObject({ status: 404, json: { code: 'unknown_install' } });
  });
});

describe('GET /api/anywhere/chat-ties', () => {
  it('lists the messages that wait, oldest first, and no other (PAN-8249)', async () => {
    await connect();
    await say('t0', 'e0');
    await ties.change((await ties.messages())[0]!.message, { state: 'sent', conversation: otter, sentAt: 1 });
    const ask = (eventId: string, name: string, text: string) => ties.enqueue(DESIGN, { thread: 't1', eventId, requester: 'bob', name, text, files: text === '' ? 1 : 0, passed: PASSED_OWNER });
    await ask('e1', 'Bob', `why is\n*CI* red? ${'and '.repeat(40)}`);
    await ask('e2', 'Mia', '');
    const [row] = (await call('GET', PATH)).json.ties;
    expect(row).toMatchObject({ waiting: 2, queue: [{ at: new Date(1).toISOString(), writer: 'Bob' }, { at: new Date(1).toISOString(), writer: 'Mia', words: '' }] });
    expect(row.queue[0].words).toMatch(/^why is CI red\? and .*…$/);
    expect(row.queue[0].words.length).toBeLessThanOrEqual(80);
  });

  it('says what became of the conversation', async () => {
    await connect();
    const state = async () => (await call('GET', PATH)).json.ties[0];
    recordConversationStop(otter);
    expect(await state()).toMatchObject({ state: 'stopped', conversation: { title: 'Otter' } });
    clearConversationStop(otter);
    expect(await state()).toMatchObject({ state: 'ok' });
    archiveConversation(otter);
    expect(await state()).toMatchObject({ state: 'archived', conversation: null });
  });

  it('is empty while this machine is not signed in, and then nothing can be changed', async () => {
    setChatTies(null);
    expect(await call('GET', PATH)).toEqual({ status: 200, json: { ties: [] } });
    expect(await connect()).toMatchObject({ status: 503, json: { code: 'offline' } });
    expect(await call('DELETE', `${PATH}/x`)).toMatchObject({ status: 503, json: { code: 'offline' } });
  });
});

describe('DELETE /api/anywhere/chat-ties/:id', () => {
  it('ends the tie with its messages, and tells each thread once', async () => {
    const { id } = (await connect()).json.tie;
    await say('t1', 'e1');
    await say('t1', 'e2');
    await say('t2', 'e3');

    expect(await call('DELETE', `${PATH}/${id}`)).toEqual({ status: 200, json: { ties: [] } });

    expect(await ties.messages()).toEqual([]);
    const text = 'This channel is no longer connected to the conversation, so your message gets no answer.';
    await eventually(() => expect(posts).toEqual([`t1: ${text}`, `t2: ${text}`]));
    expect(await call('DELETE', `${PATH}/${id}`)).toMatchObject({ status: 404, json: { code: 'unknown_tie' } });
  });
});

describe('/api/anywhere/chat-ties/:id/answers (PAN-7990)', () => {
  const at = (minute: number) => `2026-12-29T11:${String(minute).padStart(2, '0')}:00.000Z`;
  const row = (role: string, id: string, text: string, minute: number) => ({ role, id, text, createdAt: at(minute) });
  const connectTeam = async (): Promise<string> => `${PATH}/${(await connect({ provider: 'google-chat', installationId: '1001', place: 'AAAA', placeLabel: 'Team' })).json.tie.id}/answers`;

  beforeEach(() => {
    mocks.messages = [
      row('user', 'q1', 'my private question', 1), row('assistant', 'a1', 'Let me look.', 2), row('assistant', 'a2', 'A test is red.', 3),
      row('user', 'q2', 'and since when?', 4), row('assistant', 'a3', 'Since <users/all> Monday.', 5),
    ];
  });

  it('lists the answers and posts the chosen one alone, in the space', async () => {
    const path = await connectTeam();
    expect(await call('GET', path)).toEqual({ status: 200, json: { answers: [{ id: 'a3', at: at(5), text: 'Since <\u200busers/all> Monday.' }, { id: 'a2', at: at(3), text: 'A test is red.' }] } });
    expect(posts).toEqual([]);
    for (let time = 0; time < 2; time += 1) expect(await call('POST', path, { answer: 'a2' })).toEqual({ status: 200, json: { posted: true } });
    expect(posts).toEqual(['null: A test is red.', 'null: A test is red.']);
  });

  it('refuses Slack, an unknown answer, an agent token and a peer dashboard', async () => {
    const path = await connectTeam();
    const slack = `${PATH}/${(await connect()).json.tie.id}/answers`;
    const agent = await createAccessToken({ name: 'agent:work:b', kind: 'token', scopes: ['tell'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' });
    const send = (to: string, body: unknown = { answer: 'a2' }, headers?: Record<string, string>) => call('POST', to, body, headers);

    for (const answer of ['a1', 'q1', 'nope']) expect(await send(path, { answer }), answer).toMatchObject({ status: 404, json: { code: 'unknown_answer' } });
    for (const body of [{}, { answer: '' }, { answer: 1 }, []]) expect(await send(path, body)).toMatchObject({ status: 400, json: { code: 'bad_request' } });
    for (const method of ['GET', 'POST']) {
      const body = method === 'POST' ? { answer: 'a2' } : undefined;
      expect(await call(method, slack, body)).toMatchObject({ status: 409, json: { code: 'not_google_chat' } });
      expect(await call(method, `${PATH}/x/answers`, body)).toMatchObject({ status: 404, json: { code: 'unknown_tie' } });
      expect((await call(method, path, body, { authorization: `Bearer ${agent.token}` })).status).toBe(403);
      expect((await call(method, path, body, {})).status).toBe(401);
      expect(requiredScopeFor(method, path)).toBe('admin');
    }
    mocks.peer = true;
    expect(await send(path)).toMatchObject({ status: 503, json: { code: 'peer' } });
    mocks.peer = false;
    archiveConversation(otter);
    expect(await send(path)).toMatchObject({ status: 409, json: { code: 'conversation_unusable' } });
    setChatTies(null);
    expect(await send(path)).toMatchObject({ status: 503, json: { code: 'offline' } });
    expect(posts).toEqual([]);
  });

  it('says what became of a post that did not arrive', async () => {
    const path = await connectTeam();
    for (const [how, status, code] of [['timeout', 502, 'unsure'], ['offline', 503, 'offline'], ['forbidden', 502, 'refused']] as const) {
      failure = how;
      expect(await call('POST', path, { answer: 'a2' })).toMatchObject({ status, json: { code } });
    }
    failure = 'timeout';
    expect((await call('POST', path, { answer: 'a2' })).json.error).toBe('Google Chat did not confirm the post. Look in the space before you send it again.');
    failure = null;
    enabled = false;
    expect(await call('POST', path, { answer: 'a2' })).toMatchObject({ status: 409, json: { code: 'off' } });
    expect(posts).toEqual([]);
  });
});

describe('who may call the routes', () => {
  const all = async (headers?: Record<string, string>) => [
    await call('GET', PATH, undefined, headers),
    await call('POST', PATH, { ...DESIGN, conversation: otter }, headers),
    await call('DELETE', `${PATH}/x`, undefined, headers),
  ];

  it('refuses an agent token, a scoped token, no credential and a channel request on all three', async () => {
    const agent = await createAccessToken({ name: 'agent:work:a', kind: 'token', scopes: ['tell'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' });
    const scoped = await createAccessToken({ name: 'reader', kind: 'token', scopes: ['read:state', 'tell'] });
    for (const { token } of [agent, scoped]) expect((await all({ authorization: `Bearer ${token}` })).map(({ status }) => status)).toEqual([403, 403, 403]);
    expect((await all({})).map(({ status }) => status)).toEqual([401, 401, 401]);
    mocks.channelOfRequest.mockReturnValue({ mode: 'link' });
    expect((await all()).map(({ status, json }) => [status, json.code])).toEqual([[403, 'channel'], [403, 'channel'], [403, 'channel']]);
    expect(await ties.all()).toEqual([]);
    for (const [method, path] of [['GET', PATH], ['POST', PATH], ['DELETE', `${PATH}/x`]] as const) expect(requiredScopeFor(method, path)).toBe('admin');
  });

  it('a peer dashboard reads but refuses the two writes', async () => {
    mocks.peer = true;
    const [read, ...writes] = await all();
    expect(read!.status).toBe(200);
    for (const write of writes) expect(write).toEqual({ status: 503, json: { error: 'Change this on the main dashboard', code: 'peer' } });
  });
});
