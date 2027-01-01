/** PAN-8188 WI-1: the chats of a person with a bot, through the served routes and on a real database. Credentials and sessions are fakes. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../../tests/helpers/eventually.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8188-binding-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8188-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { getManagedBot, insertManagedBot, setManagedBotState, updateManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { getManagedBotJob, insertManagedBotGrant, managedBotAuthorityDatabase, managedBotJobOfRunner, revokeManagedBotGrant } = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { addManagedBotNote } = await import('../../../../../lib/overdeck/managed-bot-effect-records.js');
const { getManagedBotChat, moveManagedBotChatMessage } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { createConversation, getConversationByName, listConversations, markConversationEnded } = await import('../../../../../lib/overdeck/conversations.js');
const { listStartMessages } = await import('../../../../../lib/overdeck/conversation-scheduled-messages.js');
const { makeManagedBotChatsRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { effectsManagedBotAuthority } = await import('../authority-effects.js');
const { bindingManagedBotChats, defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { defaultManagedBotResumeDeps, resumeManagedBotChats } = await import('../chats-resume.js');
const { managedBotChatFence, withoutManagedBotSessions } = await import('../../../managed-bot-chat-fence.js');
const { teamMemberFence } = await import('../../../team-member-fence.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const T0 = Date.parse('2026-12-31T12:00:00.000Z');
const OPS = `mb_${'a'.repeat(32)}`;
const DOCS = `mb_${'b'.repeat(32)}`;
const RUNTIME = { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' } as const;

const OWNER: DashboardCredential = { kind: 'root-session' };
const CLI: DashboardCredential = { kind: 'internal-token' };
const member = (id: string): DashboardCredential => ({ kind: 'member', tokenId: `t-${id}`, userId: id, orgId: 'org', login: id, scopes: [] });
const [ADA, BOB] = [member('ada'), member('bob')];
const CONNECTED: DashboardCredential = { kind: 'token', tokenId: 't-bot', scopes: ['read:conversations', 'read:state', 'tell'], oauthClientId: 'odc_1' };

let now: number;
let launched: string[];
let stopped: string[];
let operations = 0;
const op = (): string => `operation-${++operations}`;

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
let stopFails: boolean;
const stopConversation = async (name: string) => {
  if (stopFails) throw new Error('the agent still runs');
  stopped.push(name);
  markConversationEnded(name);
};
let folder: string | null;
const resume = resumeManagedBotChats(admission, effectsManagedBotAuthority(admission), {
  ...defaultManagedBotResumeDeps(),
  now: () => now,
  selfId: async () => HERE,
  workingDirectory: async () => folder,
  launchConversation: (name) => { launched.push(name); },
  stopConversation,
});
const layer = makeManagedBotChatsRouteLayer(bindingManagedBotChats(admission, {
  ...defaultManagedBotChatsDeps((chatId) => { resume.wake(chatId); void resume.pass(); }), now: () => now, selfId: async () => HERE, stopConversation,
}), resume);

async function call(credential: DashboardCredential | null, method: string, path: string, body: unknown = {}) {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    headers: { 'x-overdeck-internal-token': 'pan-8188-test-token', 'Content-Type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const payload = response.body as unknown as { body: Uint8Array };
  const text = new TextDecoder().decode(payload.body);
  return { status: response.status, headers: response.headers, text, json: (response.headers['content-type'] === 'application/octet-stream' ? {} : JSON.parse(text)) as Record<string, any> };
}

const home = async (credential: DashboardCredential, bot = OPS): Promise<string> => (await call(credential, 'POST', `/api/managed-bots/${bot}/chats`, { kind: 'home' })).json['chat'].id;
const side = async (credential: DashboardCredential, thread: string, fields: Record<string, unknown> = {}): Promise<string> =>
  (await call(credential, 'POST', `/api/managed-bots/${OPS}/chats`, { kind: 'side', thread, ...fields })).json['chat'].id;
const send = (credential: DashboardCredential, chat: string, text: string, operationId = op()) => call(credential, 'POST', `/api/managed-bots/chats/${chat}/messages`, { text, operationId });
const read = (credential: DashboardCredential, chat: string) => call(credential, 'GET', `/api/managed-bots/chats/${chat}`);
const texts = async (credential: DashboardCredential, chat: string): Promise<string[]> => (await read(credential, chat)).json['messages'].map(({ text }: { text: string }) => text);
const started = (count: number) => eventually(() => expect(launched).toHaveLength(count));
/** What the bot says in its job, as the broker writes it. */
function reply(chat: string, text: string): void {
  addManagedBotNote(getManagedBotChat(chat)!.jobId!, 'reply', text, now);
}
function answerAll(chat: string): void {
  for (const { id } of managedBotAuthorityDatabase().prepare("SELECT id FROM managed_bot_chat_messages WHERE chat_id = ? AND status = 'sending'").all<{ id: string }>(chat)) moveManagedBotChatMessage(id, ['sending'], 'answered', null);
}
function grant(id: string, projects: string[] | null = null): void {
  insertManagedBotGrant({ id: `mbg_${id}`, botId: OPS, principal: { kind: 'member', id: `org/${id}`, label: id }, rights: ['view', 'request', 'reply'], projects }, null, now);
}

beforeEach(() => {
  now = T0;
  folder = TEST_HOME;
  launched = [];
  stopped = [];
  stopFails = false;
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, file), { force: true });
  for (const [id, handle, projects] of [[OPS, 'ops', ['overdeck', 'site']], [DOCS, 'docs', ['site']]] as const) {
    insertManagedBot({
      id, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle, name: handle, purpose: '', avatar: 'bot',
      runtime: RUNTIME, projects, skills: [],
    }, { id: op(), fingerprint: handle }, T0);
  }
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('binding.ac1', () => {
  it('makes one Home and one session of two first messages at the same moment', async () => {
    const opened = await Promise.all([OWNER, CLI, OWNER].map((who) => call(who, 'POST', `/api/managed-bots/${OPS}/chats`, { kind: 'home' })));
    expect(opened.map(({ status }) => status).sort()).toEqual([200, 200, 201]);
    const ids = new Set(opened.map(({ json }) => json['chat'].id));
    expect(ids.size).toBe(1);
    const [chat] = [...ids] as string[];
    expect(launched).toEqual([]);

    const sent = await Promise.all([send(OWNER, chat!, 'First'), send(CLI, chat!, 'Second')]);
    expect(sent.map(({ status }) => status)).toEqual([202, 202]);
    await started(1);
    expect(managedBotAuthorityDatabase().prepare('SELECT COUNT(*) AS n FROM managed_bot_jobs').get<{ n: number }>()!.n).toBe(1);
    expect(await texts(OWNER, chat!)).toEqual(['First', 'Second']);
    // The bot is asked for work only through its session, and that session is bound to the job of the chat.
    const { conversation, jobId } = getManagedBotChat(chat!)!;
    expect(managedBotJobOfRunner({ kind: 'conversation', id: conversation! })).toBe(jobId);
    expect(getConversationByName(conversation!)).toMatchObject({ harness: 'claude-code', model: RUNTIME.model, effort: 'high', awaitingStart: 'waiting', bareContext: true, skipClaudeMd: true });
    expect(listStartMessages(conversation!)).toHaveLength(1);
    expect(listConversations({ withoutBots: true })).toEqual([]);
  });

  it('gives each person a Home of their own', async () => {
    grant('ada');
    grant('bob');
    const [owner, ada, bob, other] = [await home(OWNER), await home(ADA), await home(BOB), await home(OWNER, DOCS)];
    expect(new Set([owner, ada, bob, other]).size).toBe(4);
    await send(ADA, ada, 'My plan');
    await started(1);
    expect(getManagedBotJob(getManagedBotChat(ada)!.jobId!)).toMatchObject({ principal: { kind: 'member', id: 'org/ada' }, source: 'team', installation: 'org' });
    for (const stranger of [OWNER, BOB]) expect(await read(stranger, ada)).toMatchObject({ status: 404, json: { error: 'There is no such chat.', code: 'unknown-chat' } });
    expect((await call(BOB, 'GET', '/api/managed-bots/chats')).json['chats'].map(({ id }: { id: string }) => id)).toEqual([bob]);
  });

  it('gives a new Home to somebody whose Home is on a project the bot has lost, and keeps the old one behind its project', async () => {
    const setProjects = (projects: string[]) => updateManagedBot(OPS, getManagedBot(OPS)!.revision, { projects }, true, { id: op(), fingerprint: projects.join() }, now);
    const open = async (project: string | null) => (await call(OWNER, 'POST', `/api/managed-bots/${OPS}/chats`, { kind: 'home', project })).json['chat'].id as string;
    const old = await open('overdeck');
    await send(OWNER, old, 'About overdeck');
    expect(await open('site')).toBe(old);
    setProjects(['site']);
    expect((await read(OWNER, old)).status).toBe(404);
    const fresh = await open('site');
    expect(fresh).not.toBe(old);
    expect(await open(null)).toBe(fresh);
    expect((await read(OWNER, fresh)).json).toMatchObject({ chat: { kind: 'home', projectKey: 'site' }, messages: [] });
    expect((await read(OWNER, old)).status).toBe(404);
    // With the project the old one comes back, beside the Home of now.
    setProjects(['overdeck', 'site']);
    expect((await read(OWNER, old)).json).toMatchObject({ chat: { kind: 'side' }, messages: [{ text: 'About overdeck' }] });
    expect(await open('overdeck')).toBe(fresh);
  });

  it('takes "no project" at its word, and the only project only when nothing is said', async () => {
    const open = async (credential: DashboardCredential, body: Record<string, unknown>) => (await call(credential, 'POST', `/api/managed-bots/${DOCS}/chats`, { kind: 'home', ...body })).json['chat'].projectKey;
    insertManagedBotGrant({ id: 'mbg_docs', botId: DOCS, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request'], projects: null }, null, now);
    expect(await open(OWNER, { project: null })).toBeNull();
    expect(await open(ADA, {})).toBe('site');
  });

  it('keeps the histories of two jobs apart when the server and the page start again', async () => {
    const [release, docs] = [await side(OWNER, 'task-1'), await side(OWNER, 'task-2')];
    expect(await side(OWNER, 'task-1')).toBe(release);
    await send(OWNER, release, 'Check the release');
    await started(1);
    await send(OWNER, docs, 'Fix the docs');
    await started(2);
    reply(release, 'The release is ready');
    closeOverdeckDatabase();
    reply(docs, 'The docs are fixed');
    expect(await texts(OWNER, release)).toEqual(['Check the release', 'The release is ready']);
    expect(await texts(OWNER, docs)).toEqual(['Fix the docs', 'The docs are fixed']);
    expect((await call(OWNER, 'GET', '/api/managed-bots/chats')).json['chats'].map(({ title, unread }: { title: string; unread: number }) => [title, unread]).sort()).toEqual([['Check the release', 1], ['Fix the docs', 1]]);
  });

  it('stores a message once, whatever number of times it is sent', async () => {
    const chat = await home(OWNER);
    const first = await send(OWNER, chat, 'Hello', 'operation-same');
    const again = await send(OWNER, chat, 'Hello', 'operation-same');
    expect(again).toMatchObject({ status: 200, json: { replayed: true, message: { id: first.json['message'].id } } });
    expect((await send(OWNER, chat, 'Something else', 'operation-same')).json['code']).toBe('operation-reused');
    expect(await texts(OWNER, chat)).toEqual(['Hello']);
  });

  it('says in the chat why the bot did not start', async () => {
    const chat = await home(OWNER);
    folder = null;
    expect((await send(OWNER, chat, 'Hello')).status).toBe(202);
    await eventually(async () => expect((await read(OWNER, chat)).json['messages'][0]).toMatchObject({ status: 'failed', code: 'project-missing' }));
    expect(getManagedBotChat(chat)!.conversation).toBeNull();
  });
});

describe('binding.ac2', () => {
  const adopt = (credential: DashboardCredential, fields: Record<string, unknown>) => call(credential, 'POST', `/api/managed-bots/${OPS}/chats/adopt`, { conversation: 'release-talk', kind: 'home', ...fields });
  const preview = (credential: DashboardCredential, conversation = 'release-talk') => call(credential, 'POST', `/api/managed-bots/${OPS}/chats/preview-adoption`, { conversation });
  beforeEach(() => {
    createConversation({
      name: 'release-talk', tmuxSession: 'conv-release-talk', cwd: TEST_HOME, projectKey: 'overdeck', claudeSessionId: '22222222-2222-4222-8222-222222222222',
      title: 'Release talk', harness: 'claude-code', model: 'claude-opus-5-6', effort: 'high', startOrigin: { startedBy: 'operator' },
    });
  });

  it('goes on with a conversation of the operator and leaves its owner, name and transcript alone', async () => {
    const before = getConversationByName('release-talk')!;
    const shown = await preview(OWNER);
    expect(shown.json['preview']).toMatchObject({ title: 'Release talk', projectKey: 'overdeck', folder: TEST_HOME, running: true, runtime: { harness: 'claude-code', model: 'claude-opus-5-6' } });
    expect(managedBotAuthorityDatabase().prepare('SELECT COUNT(*) AS n FROM managed_bot_jobs').get<{ n: number }>()!.n).toBe(0);
    const adopted = await adopt(OWNER, { token: shown.json['preview'].token });
    expect(adopted).toMatchObject({ status: 201, json: { chat: { kind: 'home', mine: true, projectKey: 'overdeck', adoptedConversation: 'release-talk' } } });
    // It ran without the boundary of a bot, so it was stopped, and its next start has one.
    expect(stopped).toEqual(['release-talk']);
    expect(managedBotJobOfSession('conversation', 'release-talk')).toBe(getManagedBotChat(adopted.json['chat'].id)!.jobId);
    expect(getConversationByName('release-talk')).toMatchObject({ name: before.name, claudeSessionId: before.claudeSessionId, startedBy: 'operator', title: 'Release talk', archivedAt: null, bareContext: true, skipClaudeMd: true });
    expect(listConversations({ withoutBots: true }).map(({ name }) => name)).toEqual(['release-talk']);
    // The chat does not show the earlier turns, and a repeated request changes nothing.
    expect(await texts(OWNER, adopted.json['chat'].id)).toEqual([]);
    expect(await adopt(OWNER, { token: shown.json['preview'].token })).toMatchObject({ status: 200, json: { chat: { id: adopted.json['chat'].id } } });
  });

  it('refuses a stale preview, a second owner and a conversation the bot may not have', async () => {
    const { token } = (await preview(OWNER)).json['preview'];
    for (const who of [CLI, ADA, CONNECTED]) expect((await adopt(who, { token })).json['code']).toBe('operator-in-person');
    markConversationEnded('release-talk');
    expect((await adopt(OWNER, { token })).json['code']).toBe('changed');
    createConversation({ name: 'elsewhere', tmuxSession: 'conv-elsewhere', cwd: TEST_HOME, projectKey: 'private', claudeSessionId: 'x', harness: 'claude-code', model: 'claude-opus-5-6' });
    createConversation({ name: 'codex-talk', tmuxSession: 'conv-codex-talk', cwd: TEST_HOME, projectKey: 'overdeck', claudeSessionId: 'y', harness: 'codex', model: 'gpt-5.5' });
    for (const name of ['elsewhere', 'codex-talk', 'not-there']) expect(await preview(OWNER, name)).toMatchObject({ status: 409, json: { code: 'not-adoptable' } });
    expect(stopped).toEqual([]);
  });

  it('gives a different member and a connected bot neither transcript nor attachment behind a link', async () => {
    grant('ada');
    const { token } = (await preview(OWNER)).json['preview'];
    const chat = (await adopt(OWNER, { token })).json['chat'].id as string;
    expect((await read(ADA, chat)).status).toBe(404);
    expect((await send(ADA, chat, 'What did they say?')).status).toBe(404);
    const row = String(getConversationByName('release-talk')!.id);
    // The router ends a path at `;`, and somebody can still know the id of the transcript from before.
    for (const ref of ['release-talk', 'conv-release-talk', row, `${row};x`, 'release%2Dtalk', '22222222-2222-4222-8222-222222222222']) {
      for (const tail of ['', '/messages', '/attachments/plan.pdf']) {
        const link = `/api/conversations/${ref}${tail}`;
        expect(teamMemberFence(ADA, 'GET', link), link).toBe(true);
        expect(managedBotChatFence(CONNECTED, link), link).toBe(true);
        expect(managedBotChatFence(OWNER, link), link).toBe(false);
      }
    }
    for (const address of ['/ws/terminal?session=conv-release-talk', '/ws/terminal?session=conv-release-talk#x', '/ws/terminal;session=conv-release-talk']) expect(managedBotChatFence(CONNECTED, address), address).toBe(true);
    // Every other conversation stays open to a caller whose scope covers it.
    createConversation({ name: 'plain', tmuxSession: 'conv-plain', cwd: TEST_HOME });
    expect(managedBotChatFence(CONNECTED, '/api/conversations/plain/messages?limit=1')).toBe(false);
    // The list of conversations is the operator's too, so an adopted one stays in it only for them.
    const listed = (who: DashboardCredential) => withoutManagedBotSessions(listConversations({ withoutBots: true }), who).map(({ name }) => name).sort();
    expect(listed(OWNER)).toEqual(['plain', 'release-talk']);
    expect(listed(CONNECTED)).toEqual(['plain']);
  });

  it('shows somebody who comes in later nothing from before, not through the bot either', async () => {
    grant('ada');
    const chat = await side(OWNER, 'task-1', { project: 'overdeck' });
    await send(OWNER, chat, 'The password hint is blue');
    await started(1);
    const invite = () => call(OWNER, 'POST', `/api/managed-bots/chats/${chat}/invite`, { principal: { kind: 'member', id: 'org/ada' } });
    expect((await invite()).json['code']).toBe('chat-busy');
    reply(chat, 'Noted');
    answerAll(chat);
    const { conversation, jobId } = getManagedBotChat(chat)!;
    // Nobody comes in while the session that knows the earlier part may still run.
    stopFails = true;
    expect(await invite()).toMatchObject({ status: 503, json: { code: 'stop-failed' } });
    expect((await read(ADA, chat)).status).toBe(404);
    stopFails = false;
    expect((await invite()).json['members']).toHaveLength(2);
    // The conversation knows the earlier part, so the next message starts another one.
    expect(stopped).toEqual([conversation]);
    expect(getManagedBotJob(jobId!)!.status).toBe('stopped');
    expect(await texts(ADA, chat)).toEqual([]);
    expect((await call(ADA, 'GET', '/api/managed-bots/chats')).json['chats'][0]).toMatchObject({ id: chat, mine: false, unread: 0, adoptedConversation: null });
    expect((await send(ADA, chat, 'Hello from Ada')).status).toBe(202);
    await started(2);
    // The session holds every command, so its name is for the operator alone.
    const sessionFor = async (who: DashboardCredential) => (await call(who, 'GET', '/api/managed-bots/chats')).json['chats'].find(({ id }: { id: string }) => id === chat).session;
    expect(await sessionFor(OWNER)).toBe(getManagedBotChat(chat)!.conversation);
    expect(await sessionFor(OWNER)).toMatch(/^mbot-/);
    expect(await sessionFor(ADA)).toBeNull();
    expect(getManagedBotChat(chat)!.conversation).not.toBe(conversation);
    expect(await texts(ADA, chat)).toEqual(['Hello from Ada']);
    expect(await texts(OWNER, chat)).toEqual(['The password hint is blue', 'Noted', 'Hello from Ada']);
    // The work is still the owner's, whoever wrote the message.
    expect(getManagedBotJob(getManagedBotChat(chat)!.jobId!)!.principal.kind).toBe('operator');
  });

  it('lets nobody in who has no access to the bot, and nobody into a Home', async () => {
    const chat = await side(OWNER, 'task-1', { project: 'overdeck' });
    const invite = (target: string, id: string) => call(OWNER, 'POST', `/api/managed-bots/chats/${target}/invite`, { principal: { kind: 'member', id } });
    expect((await invite(chat, 'org/ada')).json['code']).toBe('no-access');
    grant('ada', ['site']);
    expect((await invite(chat, 'org/ada')).json['code']).toBe('no-access');
    grant('bob');
    expect((await invite(await home(OWNER), 'org/bob')).json['code']).toBe('home-is-private');
    expect((await invite(chat, 'org/bob')).status).toBe(200);
    expect((await call(BOB, 'POST', `/api/managed-bots/chats/${chat}/invite`, { principal: { kind: 'member', id: 'org/ada' } })).status).toBe(404);
    expect((await call(OWNER, 'POST', `/api/managed-bots/chats/${chat}/remove`, { principal: { kind: 'member', id: 'org/bob' } })).status).toBe(200);
    expect((await read(BOB, chat)).status).toBe(404);
  });

  it('ends with the access: a revoke closes the chat to its owner and the bot takes no message', async () => {
    grant('ada');
    const chat = await home(ADA);
    await send(ADA, chat, 'Hello');
    await started(1);
    revokeManagedBotGrant('mbg_ada', now);
    expect((await read(ADA, chat)).status).toBe(404);
    expect((await send(ADA, chat, 'Still there?')).status).toBe(404);
    expect((await call(ADA, 'POST', `/api/managed-bots/${OPS}/chats`, { kind: 'home' })).status).toBe(403);
    const own = await home(OWNER);
    setManagedBotState(OPS, 1, 'pause', { id: op(), fingerprint: 'pause' }, now);
    expect((await send(OWNER, own, 'Hello')).json['code']).toBe('bot-unavailable');
    expect((await read(OWNER, own)).status).toBe(200);
  });

  it('gives the session of a bot no chat at all', async () => {
    const chat = await home(OWNER);
    await send(OWNER, chat, 'Hello');
    await started(1);
    const session: DashboardCredential = { kind: 'token', tokenId: 's', scopes: ['admin', 'read:conversations'], agentId: launched[0]!, agentKind: 'conversation' };
    expect((await read(session, chat)).status).toBe(404);
    expect((await call(session, 'GET', '/api/managed-bots/chats')).status).toBe(403);
    expect((await call(session, 'POST', `/api/managed-bots/${DOCS}/chats`, { kind: 'home' })).status).toBe(403);
    expect(managedBotChatFence(session, `/api/agents/conv-${launched[0]!}/heartbeat`)).toBe(false);
  });
});

describe('files of a chat', () => {
  const add = (credential: DashboardCredential, chat: string, fields: Record<string, unknown> = {}) =>
    call(credential, 'POST', `/api/managed-bots/chats/${chat}/files`, { name: 'notes.html', type: 'text/html', contentBase64: Buffer.from('<b>Heron</b>').toString('base64'), ...fields });
  const sendWith = (credential: DashboardCredential, chat: string, files: unknown) => call(credential, 'POST', `/api/managed-bots/chats/${chat}/messages`, { text: 'Read this', files, operationId: op() });

  it('go with one message of their author, always as a download, to whoever may read that message', async () => {
    grant('ada');
    const chat = await side(OWNER, 'task-1', { project: 'overdeck' });
    const { id } = (await add(OWNER, chat)).json['file'];
    // Nobody sees it before it is sent, and it belongs to this chat.
    expect((await call(OWNER, 'GET', `/api/managed-bots/files/${id}`)).status).toBe(404);
    expect((await sendWith(OWNER, await side(OWNER, 'task-2'), [id])).json['code']).toBe('unknown-file');
    expect((await sendWith(OWNER, chat, [id])).json['message'].files).toEqual([{ id, name: 'notes.html', size: 12 }]);
    expect((await sendWith(OWNER, chat, [id])).json['code']).toBe('unknown-file');
    const file = await call(OWNER, 'GET', `/api/managed-bots/files/${id}`);
    expect(file.text).toBe('<b>Heron</b>');
    expect(file.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'content-disposition': "attachment; filename*=UTF-8''notes.html", 'x-content-type-options': 'nosniff' });
    await started(1);
    expect(listStartMessages(launched[0]!)[0]!.text).toMatch(/Read this\n\n@\S+notes\.html$/);

    reply(chat, 'Noted');
    answerAll(chat);
    await call(OWNER, 'POST', `/api/managed-bots/chats/${chat}/invite`, { principal: { kind: 'member', id: 'org/ada' } });
    expect((await call(ADA, 'GET', `/api/managed-bots/files/${id}`)).status).toBe(404);
    const later = (await add(OWNER, chat)).json['file'].id;
    // Not even somebody in the chat sends what another person put there.
    expect((await sendWith(ADA, chat, [later])).json['code']).toBe('unknown-file');
    await sendWith(OWNER, chat, [later]);
    expect((await call(ADA, 'GET', `/api/managed-bots/files/${later}`)).status).toBe(200);
    expect((await call(BOB, 'GET', `/api/managed-bots/files/${later}`)).status).toBe(404);
  });

  it('are refused with a name of more than one line, without content, and from somebody who is not in the chat', async () => {
    const chat = await home(OWNER);
    for (const fields of [{ name: 'a\nb.txt' }, { name: '../a.txt' }, { name: '' }, { contentBase64: 'not base64!' }, { contentBase64: '' }]) {
      expect((await add(OWNER, chat, fields)).json['code']).toBe('file-refused');
    }
    expect((await add(BOB, chat)).status).toBe(404);
    expect((await sendWith(OWNER, chat, ['a', 'a'])).status).toBe(400);
  });
});
