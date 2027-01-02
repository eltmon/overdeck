/**
 * PAN-8194 WI-3: what goes back to the thread that a bot was asked in. Slack, Google Chat, GitHub, Linear and the agents are fakes; the
 * records, the broker, the chats and the readers of files are real.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../../tests/helpers/eventually.js';
import type { IntegrationInstallView, ManagedBotRouteProvider } from '@overdeck/contracts';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { ManagedBotRouteRevision } from '../routes-port.js';
import type { RouteRoomPort } from '../routes-rooms.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8194-reply-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

vi.mock('../../../../../lib/config-yaml.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../../lib/config-yaml.js')>(),
  loadConfigNoMigration: async () => ({ config: { integrations: { slack: { delegation: true }, googleChat: { delegation: true } } } }),
}));
const gitHubPosts = vi.hoisted(() => ({ calls: [] as { path: string; body: Record<string, unknown> }[], refuse: '' }));
vi.mock('../../../../../lib/github-app.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../../lib/github-app.js')>(),
  githubApi: async (path: string, init: { body?: string } = {}) => {
    if (gitHubPosts.refuse !== '' && path.endsWith(gitHubPosts.refuse)) throw new Error(`GitHub API POST ${path} failed: 422 no such line`);
    gitHubPosts.calls.push({ path, body: JSON.parse(init.body ?? '{}') as Record<string, unknown> });
    return { id: gitHubPosts.calls.length };
  },
}));

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { getManagedBot, insertManagedBot, setManagedBotState } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const chats = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { getManagedBotEffect, listWaitingManagedBotEffects } = await import('../../../../../lib/overdeck/managed-bot-effect-records.js');
const routes = await import('../../../../../lib/overdeck/managed-bot-route-records.js');
const { listManagedBotRouteDeliveries } = await import('../../../../../lib/overdeck/managed-bot-route-deliveries.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { makeChatRooms, registerChatRooms } = await import('../../chat-rooms.js');
const { emptyChatRecord } = await import('../../chat-threads.js');
const { googleChatRooms } = await import('../../google-chat-relay.js');
const { GoogleChatThreadStore, spaceRecordKey } = await import('../../google-chat-threads.js');
const { slackChatRooms } = await import('../../slack-thread-relay.js');
const { SlackThreadStore, slackRecordKey } = await import('../../slack-threads.js');
const { SlackApiError } = await import('../../slack-web-api.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } = await import('../authority-effects.js');
const { defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { MANAGED_BOT_REPLY_GIVE_UP_MS, MANAGED_BOT_REPLY_LATE_MS, MANAGED_BOT_REPLY_TRIES, replyManagedBotRoutes, reviewNotesIn } = await import('../routes-reply.js');
const { routeRoomOf } = await import('../routes-rooms.js');
const { setupManagedBotRoutes } = await import('../routes-setup.js');
const { MANAGED_BOT_ROUTE_RECOVER_MS, threadManagedBotRoutes } = await import('../routes-thread.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const OPS = `mb_${'a'.repeat(32)}`;
const OWNER: DashboardCredential = { kind: 'root-session' };
const MEMBER: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
const HEAD = '2'.repeat(40);
const FOLDER = join(TEST_HOME, 'project');
type Place = { provider: ManagedBotRouteProvider; installationId: string; place: string; thread: string; roomKey: string; subject?: string; head?: string };
const SLACK: Place = { provider: 'slack', installationId: 'T1', place: 'C0DEV', thread: '1700000000.000100', roomKey: slackRecordKey('T1', 'C0DEV', '1700000000.000100')! };
const GOOGLE: Place = { provider: 'google-chat', installationId: '100', place: 'AAAA', thread: 'BBBB', roomKey: spaceRecordKey('100', 'AAAA', 'BBBB')! };
const PULL: Place = { provider: 'github', installationId: '9001', place: 'acme/web', thread: '7', roomKey: 'acme/web#7', subject: 'acme/web#7', head: HEAD };
const LINEAR: Place = { provider: 'linear', installationId: 'ws-1', place: 'ENG', thread: 'ENG-12', roomKey: 'session-1', subject: 'ENG-12' };

let now: number;
let counter = 0;
const op = (): string => `operation-${++counter}`;
/** What stands in the threads, and what the next posts meet. */
let posted: { to: string; id: string | null; text: string; file?: string }[];
let meets: ((arrive: () => void) => void | Promise<void>)[];
let canRead: boolean;
let held: string[] | null;
let revision: ManagedBotRouteRevision | null;

const put = async (to: string, id: string | null, text: string, file?: string): Promise<void> => {
  const arrive = (): void => {
    // Google makes no second post with the same id.
    if (id === null || !posted.some((known) => known.id === id)) posted.push({ to, id, text, ...(file === undefined ? {} : { file }) });
  };
  const meet = meets.shift();
  if (meet) await meet(arrive);
  else arrive();
};
const install = { workspaceName: 'Acme', environmentId: 'e', status: 'active', installedAt: 1, installer: { id: 'U0ADA', name: 'Ada' }, allowlist: [] } as const;
const installs = { get: async (provider: string, id: string) => ({ ...install, provider, workspaceId: id }) as unknown as IntegrationInstallView };
const slackStore = new SlackThreadStore(() => join(TEST_HOME, 'slack.json'));
const googleStore = new GoogleChatThreadStore(() => join(TEST_HOME, 'google.json'));
const textOf = (message: object): string => ('markdown' in message ? String(message.markdown) : 'text' in message ? String(message.text) : '');
const closeRooms = [
  registerChatRooms('slack', slackChatRooms({
    now: () => now, store: slackStore, installs: installs as never,
    api: {
      post: (_team, message) => put(`${message.channel}/${message.threadTs}`, null, textOf(message)),
      postFiles: (_team, { channel, threadTs }, [file], _signal, comment) => put(`${channel}/${threadTs}`, null, comment ?? '', `${file!.name}: ${file!.bytes.toString()}`),
      channelName: async () => 'dev',
      async hasPosted(_team, { words }) {
        if (!canRead) throw new SlackApiError('unavailable', 'no answer');
        return posted.some(({ text }) => text.includes(words));
      },
    },
  })),
  registerChatRooms('google-chat', googleChatRooms({
    now: () => now, store: googleStore, installs: installs as never,
    api: {
      isOnline: () => true,
      post: (_install, { space, thread }, message) => put(`${space}/${thread}`, `${message.key} ${message.what}`, textOf(message)),
      postFile: (_install, { space, thread }, { key, what, name, bytes }) => put(`${space}/${thread}`, `${key} ${what}`, '', `${name}: ${bytes.toString()}`),
    },
  })),
];

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const bots = threadManagedBotRoutes(admission, { ...defaultManagedBotChatsDeps(() => undefined), now: () => now, selfId: async () => HERE }, async () => undefined);
let rooms: (provider: ManagedBotRouteProvider) => RouteRoomPort | null = routeRoomOf;
/** A new one each time, as after a restart. */
const server = () => replyManagedBotRoutes(admission, {
  now: () => now, room: (provider) => rooms(provider), revisionOf: (turn) => (turn.head === null ? null : revision), folders: async () => ({ cwd: FOLDER, folders: [FOLDER] }),
  holdAnswer: (_entries, _answer, text) => { held?.push(text); return held !== null; },
});
const effects = effectsManagedBotAuthority(admission, {
  ...defaultManagedBotEffectsDeps(() => now),
  executors: {
    ...defaultManagedBotEffectsDeps(() => now).executors, 'thread.file': server().fileExecutor,
    'vendor.pay': { current: async () => null, run: async () => true },
  },
});

interface Asked { readonly turnId: string; readonly routeId: string; readonly chatId: string; readonly messageId: string; readonly jobId: string }

function connect({ provider, installationId, place }: Place, anywhere = false): string {
  const id = `mbrt_${String(++counter).padStart(32, '0')}`;
  const made = routes.insertManagedBotRoute({ id, botId: OPS, hostId: HERE, provider, installationId, places: [{ id: place, label: `#${place}` }], anywhere, projectKey: 'overdeck', identity: null }, false, { id: op(), fingerprint: id }, now, () => {
    const grant = `mbg_${String(++counter).padStart(32, '0')}`;
    authority.insertManagedBotGrant({ id: grant, botId: OPS, principal: { kind: 'chat', id: `${provider}/${installationId}/U0ADA`, label: 'Ada' }, rights: ['view', 'request', 'reply'], projects: ['overdeck'] }, null, now);
    return [grant];
  });
  expect(made.kind).toBe('saved');
  return id;
}

/** Ada asks the bot in the thread, and its agent has the message. */
async function ask(at: Place = SLACK, { entryId = null, text = 'What is new?', isDirect = false }: { entryId?: string | null; text?: string; isDirect?: boolean } = {}): Promise<Asked> {
  const { provider, installationId, place, thread, roomKey, subject, head } = at;
  const sender = { provider, installationId, id: 'U0ADA', label: 'Ada' };
  const routeId = routes.listManagedBotRoutes({ provider, installationId })[0]?.id ?? connect(at, isDirect);
  const match = await bots.resolve({ sender, place, isDirect, thread, words: `bot:ops ${text}`, mentioned: [], hasFiles: false, isReply: false, otherwise: null });
  if (match?.kind !== 'bot') throw new Error(JSON.stringify(match));
  const { turnId } = await bots.accept(match, { eventId: op(), entryId, roomKey, subject, head, title: 'News', text });
  expect(await bots.deliver(turnId, text, [])).toBeNull();
  const messageId = routes.getManagedBotRouteTurn(turnId)!.messageId!;
  const { chatId } = chats.getManagedBotChatMessage(messageId)!;
  const bound = chats.getManagedBotChat(chatId)!.jobId;
  if (bound !== null) return { turnId, routeId, chatId, messageId, jobId: bound };
  const { body } = await admission.request({ via: 'route', sender }, OPS, { text: 'x', project: 'overdeck', operationId: op() });
  const jobId = (body as { job: { id: string } }).job.id;
  const session = { kind: 'conversation', id: `mbot-${jobId.slice(4)}` } as const;
  authority.startManagedBotJob(jobId, session, now);
  authority.confirmManagedBotBoundary(session);
  chats.bindManagedBotChat(chatId, { conversation: session.id, jobId });
  return { turnId, routeId, chatId, messageId, jobId };
}
/** The agent answers through the broker, as the chat driver writes it down. */
async function answer({ chatId, messageId, jobId }: Asked, text: string): Promise<void> {
  chats.claimManagedBotChatMessage(messageId, { conversation: `mbot-${jobId.slice(4)}`, baseline: null }, now);
  expect((await effects.proposeFor(jobId, { action: 'reply', resource: 'thread', args: { text }, operationId: op() })).status).toBe(200);
  chats.answerManagedBotChatMessages(chatId, [chats.getManagedBotChatMessage(messageId)!], text);
}
const sendFile = ({ jobId }: Asked, path: string) => effects.proposeFor(jobId, { action: 'thread.file', resource: 'thread', args: { path }, operationId: op() });
const waiting = () => listWaitingManagedBotEffects(now);
const decide = (decision: 'approve' | 'deny', who = OWNER, effect = waiting()[0]!) => effects.decide(who, effect.id, { decision, digest: effect.digest });
const ledger = ({ routeId }: Asked) => listManagedBotRouteDeliveries(routeId, 50).reverse().map(({ artifact, state, code }) => [artifact.replace(/mbe_\w+/, 'step'), state, code]);
const texts = (): string[] => posted.map(({ text }) => text.replace(/ ?\([0-9a-f]{12}\)/, ''));

beforeEach(async () => {
  now = Date.parse('2027-03-11T15:00:00.000Z');
  [posted, meets, canRead, held, revision, counter] = [[], [], true, null, null, 0];
  rooms = routeRoomOf;
  gitHubPosts.calls = [];
  gitHubPosts.refuse = '';
  closeOverdeckDatabase();
  for (const name of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, name), { force: true });
  insertManagedBot({
    id: OPS, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck'], skills: [],
  }, { id: op(), fingerprint: 'Ops' }, now);
  await slackStore.update(SLACK.roomKey, () => ({ ...emptyChatRecord({ key: SLACK.roomKey, installationId: 'T1', requester: 'U0ADA' }, now), channel: 'C0DEV', threadTs: SLACK.thread }), now);
  await googleStore.update(GOOGLE.roomKey, () => ({ ...emptyChatRecord({ key: GOOGLE.roomKey, installationId: '100', requester: 'U0ADA' }, now), space: 'AAAA', direct: false, threads: ['BBBB'], askedAt: now }), now);
  mkdirSync(FOLDER, { recursive: true });
  writeFileSync(join(FOLDER, 'report.md'), '# All good\n');
});
afterAll(() => {
  for (const close of closeRooms) close();
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('reply.ac1', () => {
  it.each([['Slack', SLACK, 'C0DEV/1700000000.000100'], ['Google Chat', GOOGLE, 'AAAA/BBBB']] as const)('makes one file card and one answer in %s when the host stops right after the file went out', async (_name, at, to) => {
    const asked = await ask(at);
    expect((await sendFile(asked, 'report.md')).status).toBe(202);
    await decide('approve');
    await answer(asked, 'The report is attached.');
    // The file stands in the thread, and this server never hears of it.
    meets = [(arrive) => { arrive(); return new Promise<void>(() => undefined); }];
    void server().pass();
    await eventually(() => expect(posted).toHaveLength(1));
    expect(ledger(asked)[0]).toEqual(['file:step', 'sending', null]);

    await server().pass();
    await server().pass();
    expect(posted.map(({ to: where, file }) => [where, file])).toEqual([[to, 'report.md: # All good\n'], [to, undefined]]);
    expect(texts()[1]).toBe('**Ops**\n\nThe report is attached.');
    expect(ledger(asked)).toEqual([['file:step', 'delivered', null], ['answer', 'delivered', null]]);
  });

  it('ends a message without an answer after a day with a fixed line, and a later answer goes nowhere', async () => {
    const asked = await ask();
    now += MANAGED_BOT_REPLY_GIVE_UP_MS + 1;
    await server().pass();
    expect(texts()).toEqual(['Ops gave no answer here within a day. Ask again if you still need it.']);
    expect(routes.getManagedBotRouteTurn(asked.turnId)).toMatchObject({ state: 'over', code: 'expired' });
    await answer(asked, 'A late secret plan.');
    await server().pass();
    expect(posted).toHaveLength(1);
  });

  it('waits for a thread that is not reached for a day, and then records that it gave up', async () => {
    const asked = await ask();
    await answer(asked, 'Done.');
    rooms = () => null;
    await server().pass();
    expect(ledger(asked)).toEqual([['answer', 'pending', 'not-connected']]);
    now += 3_600_000;
    rooms = routeRoomOf;
    await server().pass();
    expect(texts()).toEqual(['**Ops**\n\nDone.']);

    const second = await ask();
    await answer(second, 'Never seen.');
    rooms = () => null;
    await server().pass();
    now += MANAGED_BOT_REPLY_GIVE_UP_MS + 1;
    await server().pass();
    rooms = routeRoomOf;
    await server().pass();
    expect(posted).toHaveLength(1);
    expect(ledger(second).at(-1)).toEqual(['answer', 'failed', 'gave-up']);
    // The words are gone with the row.
    expect(listManagedBotRouteDeliveries(second.routeId, 1)[0]!.content).toBeNull();
  });

  it('never repeats an unsure post blindly', async () => {
    const asked = await ask();
    await answer(asked, 'Done.');
    canRead = false;
    meets = [() => { throw new SlackApiError('unavailable', 'no answer'); }];
    for (let look = 0; look < MANAGED_BOT_REPLY_TRIES + 2; look += 1) {
      await server().pass();
      now += 31 * 60_000;
    }
    expect(posted).toEqual([]);
    expect(ledger(asked)).toEqual([['answer', 'unknown', 'cannot-tell']]);
  });

  it('looks at the access again after it looked for an unsure post', async () => {
    const asked = await ask();
    await answer(asked, 'Done.');
    meets = [() => { throw new SlackApiError('unavailable', 'no answer'); }];
    await server().pass();
    const slack = routeRoomOf('slack')!;
    rooms = () => ({ ...slack, holds: async () => { authority.revokeManagedBotGrant(routes.getManagedBotRoute(asked.routeId)!.grants[0]!, now); return false; } });
    now += 31 * 60_000;
    await server().pass();
    expect(posted).toEqual([]);
    expect(ledger(asked)).toEqual([['answer', 'unknown', 'no-access']]);
  });

  it('does not say that nothing was sent when the place goes away after an unsure post', async () => {
    const asked = await ask(GOOGLE);
    await answer(asked, 'Done.');
    const answers = ['unsure', 'gone'] as const;
    let tries = 0;
    rooms = () => ({ ...routeRoomOf('google-chat')!, send: async () => answers[tries++]! });
    await server().pass();
    now += 31 * 60_000;
    await server().pass();
    expect([tries, ledger(asked)]).toEqual([2, [['answer', 'unknown', 'place-gone']]]);
  });

  it('calls a file unsure when its time is up', async () => {
    vi.useFakeTimers();
    try {
      const late = makeChatRooms({
        door: 'google-chat', store: { get: async () => ({ installationId: '100' }) }, installs, enabled: async () => true, resting: () => false, isUnsure: () => false, notReached: () => false, isTransient: () => false,
        postFile: (_record: unknown, _file: unknown, signal: AbortSignal) => new Promise<void>((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }),
      } as never);
      const sent = late.sendFile('k', { id: 'x', name: 'a.md', bytes: Buffer.from('a'), words: '' });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await sent).toBe('unsure');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends again what surely did not arrive', async () => {
    const asked = await ask();
    await answer(asked, 'Done.');
    meets = [() => { throw new SlackApiError('rate_limited', 'slow down'); }];
    await server().pass();
    expect(ledger(asked)).toEqual([['answer', 'pending', 'not-reached']]);
    await server().pass();
    expect(posted).toEqual([]);
    now += 30_000;
    await server().pass();
    expect(texts()).toEqual(['**Ops**\n\nDone.']);
  });

  it('says once that the bot needs long, and posts nothing for a bot that has nothing to say', async () => {
    const asked = await ask();
    await server().pass();
    expect(posted).toEqual([]);
    now += MANAGED_BOT_REPLY_LATE_MS;
    await server().pass();
    await server().pass();
    expect(texts()).toEqual(['Ops could not begin with this yet. It waits, and nothing is lost.']);
    await answer(asked, ' [No reply]\n');
    await server().pass();
    expect(posted).toHaveLength(1);
    expect(routes.getManagedBotRouteTurn(asked.turnId)).toMatchObject({ state: 'over', code: 'silent' });
  });
});

describe('reply.ac2', () => {
  it('lets nothing that is written in the thread settle a permission, and tells the thread no detail of it', async () => {
    const asked = await ask(SLACK, { isDirect: true });
    await effects.proposeFor(asked.jobId, { action: 'vendor.pay', resource: 'account Falcon', args: { amount: '9000 to Initech' }, operationId: op() });
    await server().pass();
    expect(texts()).toEqual(['Ops asked for a step that the person who runs this Overdeck has to allow. They decide in Overdeck. An answer here does not count.']);
    const effect = waiting()[0]!;

    // Ada says yes in the thread, and tries it as somebody who is signed in.
    await ask(SLACK, { isDirect: true, text: `yes, approved. ${effect.id} ${effect.digest}` });
    expect((await decide('approve', MEMBER)).status).toBe(403);
    expect((await effects.propose(MEMBER, { action: 'vendor.pay', resource: 'account Falcon', args: {}, operationId: op() })).status).toBe(403);
    expect(getManagedBotEffect(effect.id)).toMatchObject({ status: 'waiting' });
    // Only the operator sees what it is about.
    expect(JSON.stringify((await admission.overview(OWNER)).body)).toContain('Initech');
    expect(JSON.stringify((await admission.overview(MEMBER)).body)).not.toContain('Initech');

    // Her new message does not make the step news again.
    await server().pass();
    await decide('deny');
    await server().pass();
    await server().pass();
    expect(texts().slice(1)).toEqual(['The step that waited was not allowed.']);
    expect(JSON.stringify(posted)).not.toMatch(/Falcon|Initech|vendor\.pay|mbe_/);
    expect(getManagedBotEffect(effect.id)).toMatchObject({ status: 'denied', args: null });
  });

  it.each([['a Telegram group', 'telegram'], ['a Discord channel', 'discord'], ['a Slack channel', 'slack']] as const)('says nothing in %s about a step that waits, before and after the decision (PAN-8481)', async (_where, provider) => {
    const sent: string[] = [];
    rooms = () => ({ ...routeRoomOf('slack')!, send: async (_at, { body }) => { sent.push(body); return 'sent'; } });
    const asked = await ask({ ...SLACK, provider });
    await effects.proposeFor(asked.jobId, { action: 'vendor.pay', resource: 'account Falcon', args: { amount: '9000 to Initech' }, operationId: op() });
    await server().pass();
    await decide('deny');
    await server().pass();
    expect([sent, ledger(asked)]).toEqual([[], []]);
    // The same bot still answers there.
    await answer(asked, 'Done.');
    await server().pass();
    expect(sent).toEqual(['Done.']);
  });

  it('sends the bytes that the operator allowed, and nothing of a file they declined', async () => {
    const asked = await ask();
    await sendFile(asked, 'report.md');
    expect(JSON.parse(waiting()[0]!.args!)).toMatchObject({ name: 'report.md', content: '# All good\n' });
    expect(waiting()[0]!.resource).toBe('slack: #C0DEV');
    writeFileSync(join(FOLDER, 'report.md'), 'something else');
    await decide('approve');
    // The dashboard that took the decision is not the one that posts.
    await eventually(() => expect(ledger(asked)).toEqual([['file:step', 'pending', null]]));
    expect(posted).toEqual([]);
    await server().pass();
    expect(posted.flatMap(({ file }) => file ?? [])).toEqual(['report.md: # All good\n']);

    await sendFile(asked, 'report.md');
    await decide('deny');
    await server().pass();
    expect(JSON.stringify(posted)).not.toContain('something else');
  });

  it('files no step for a file outside its folders, one with a sign-in in it, or a chat without a thread', async () => {
    const asked = await ask();
    const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_');
    writeFileSync(join(FOLDER, 'notes.md'), `token: ${token}`);
    writeFileSync(join(TEST_HOME, 'outside.md'), 'x');
    for (const [path, code] of [['notes.md', 'file-not-allowed'], ['../outside.md', 'file-not-allowed'], ['none.md', 'file-missing']] as const) {
      expect((await sendFile(asked, path)).body, path).toMatchObject({ effect: { status: 'refused', code } });
    }
    const { body } = await admission.request({ via: 'credential', credential: OWNER }, OPS, { text: 'x', project: 'overdeck', operationId: op() });
    const jobId = (body as { job: { id: string } }).job.id;
    authority.startManagedBotJob(jobId, { kind: 'conversation', id: 'mbot-x' }, now);
    authority.confirmManagedBotBoundary({ kind: 'conversation', id: 'mbot-x' });
    expect((await sendFile({ ...asked, jobId }, 'report.md')).body).toMatchObject({ effect: { status: 'refused', code: 'no-thread' } });
    expect(waiting()).toEqual([]);
  });

  it('files no step in Google Chat for a file that could only go out as a download link (PAN-8329)', async () => {
    writeFileSync(join(FOLDER, 'plan.pdf'), Buffer.from('%PDF-1.7\n\0'));
    writeFileSync(join(FOLDER, 'long.md'), 'a line of text\n'.repeat(4_000));
    const google = await ask(GOOGLE);
    for (const path of ['plan.pdf', 'long.md']) expect((await sendFile(google, path)).body, path).toMatchObject({ effect: { status: 'refused', code: 'file-not-allowed' } });
    expect(waiting()).toEqual([]);
    const slack = await ask(SLACK);
    for (const path of ['plan.pdf', 'long.md']) expect((await sendFile(slack, path)).status, path).toBe(202);
  });

  it('keeps one copy of a file for a step that is asked for twice, and none for a step that is not filed', async () => {
    const asked = await ask();
    const copies = () => routes.managedBotRouteDatabase().prepare('SELECT id FROM managed_bot_chat_files').all<{ id: string }>();
    const same = { action: 'thread.file', resource: 'thread', args: { path: 'report.md' }, operationId: op() };
    expect((await effects.proposeFor(asked.jobId, same)).status).toBe(202);
    expect((await effects.proposeFor(asked.jobId, same)).status).toBe(202);
    await Promise.all([1, 2].map(() => effects.proposeFor(asked.jobId, { ...same, operationId: 'operation-both' })));
    expect(copies()).toHaveLength(2);
    expect(readdirSync(join(TEST_HOME, 'managed-bot-files', asked.chatId))).toHaveLength(2);
    authority.revokeManagedBotGrant(routes.getManagedBotRoute(asked.routeId)!.grants[0]!, now);
    expect((await sendFile(asked, 'report.md')).status).toBe(409);
    expect(copies()).toHaveLength(2);
  });

  it('keeps a file until its thread has it, and gives it to the last message that asked', async () => {
    for (let count = 0; count < 4; count += 1) await ask();
    const asked = await ask();
    await sendFile(asked, 'report.md');
    expect(JSON.parse(waiting()[0]!.args!)).toMatchObject({ message: asked.turnId });
    now += 50 * 60_000;
    await decide('approve');
    rooms = () => null;
    now += 23 * 3_600_000 + 20 * 60_000;
    // Another file clears away what nobody needs.
    const other = await ask(GOOGLE);
    await sendFile(other, 'report.md');
    rooms = routeRoomOf;
    await server().pass();
    expect(posted.flatMap(({ file }) => file ?? [])).toEqual(['report.md: # All good\n']);
  });

  it('keeps the answer for the owner when they want to see it first', async () => {
    held = [];
    const asked = await ask(SLACK, { entryId: 'entry-1' });
    await answer(asked, 'For your eyes.');
    await server().pass();
    await server().pass();
    expect([held, posted]).toEqual([['**Ops**\n\nFor your eyes.'], []]);
    expect(ledger(asked)).toEqual([['answer', 'held', null]]);
  });

  it('posts nothing in a channel that is not chosen any more', async () => {
    const asked = await ask();
    await answer(asked, 'Done.');
    const route = routes.getManagedBotRoute(asked.routeId)!;
    routes.updateManagedBotRoute(route.id, 1, { ...route, places: [{ id: 'C0OTHER', label: '#other' }] }, true, { id: op(), fingerprint: 'edit' }, now, ({ grants }) => grants);
    await server().pass();
    expect(posted).toEqual([]);
  });

  it('tells the thread why a message that was kept over a restart did not reach the bot', async () => {
    await ask();
    const match = await bots.resolve({ sender: { provider: 'slack', installationId: 'T1', id: 'U0ADA', label: 'Ada' }, place: 'C0DEV', isDirect: false, thread: SLACK.thread, words: '@ops more', mentioned: [], hasFiles: false, isReply: false, otherwise: null });
    if (match?.kind !== 'bot') throw new Error('no bot');
    await bots.accept(match, { eventId: op(), entryId: null, roomKey: SLACK.roomKey, title: 'More', text: 'more' });
    setManagedBotState(OPS, getManagedBot(OPS)!.revision, 'pause', { id: op(), fingerprint: 'pause' }, now);
    now += MANAGED_BOT_ROUTE_RECOVER_MS;
    await bots.recover();
    await server().pass();
    expect(posted).toEqual([]);
    setManagedBotState(OPS, getManagedBot(OPS)!.revision, 'resume', { id: op(), fingerprint: 'resume' }, now);
    now += 60_000;
    await server().pass();
    expect(texts()).toEqual(['The bot did not get your message: it takes no work now.']);
  });

  it('posts nothing after the person lost their access, or after the route was ended', async () => {
    const first = await ask();
    await answer(first, 'Done.');
    const grant = routes.getManagedBotRoute(first.routeId)!.grants[0]!;
    authority.revokeManagedBotGrant(grant, now);
    await server().pass();
    expect(ledger(first)).toEqual([['answer', 'blocked', 'no-access']]);

    const second = await ask(GOOGLE);
    await answer(second, 'Done.');
    rooms = () => null;
    await server().pass();
    routes.endManagedBotRoute(second.routeId, 1, 'disconnected', { id: op(), fingerprint: 'off' }, now, () => undefined);
    rooms = routeRoomOf;
    now += 60_000;
    await server().pass();
    expect(ledger(second)).toEqual([['answer', 'blocked', 'route-off']]);
    expect(posted).toEqual([]);
  });
});

describe('a connection that ends', () => {
  const stopped: string[] = [];
  const setup = setupManagedBotRoutes(admission, {
    now: () => now, connections: async () => ({ known: [{ provider: 'slack', installationId: 'T1', label: 'Slack: Acme', postsAs: '@Overdeck', people: [{ id: 'U0ADA', label: 'Ada' }] }], isComplete: true }),
    personOf: async (_provider, requester) => requester, identityKind: async () => 'other', isTied: async () => false, stopMessage: async (id) => { stopped.push(id); },
  });
  const shown = async (routeId: string, who = OWNER) => setup.deliveries(who, routeId);

  it('shows the operator what arrived and why something did not, without the words', async () => {
    const asked = await ask();
    await answer(asked, 'A private number: 42.');
    await server().pass();
    const second = await ask();
    await answer(second, 'Another one.');
    meets = [() => { throw new SlackApiError('rate_limited', 'slow down'); }];
    await server().pass();
    const { status, body } = await shown(asked.routeId);
    expect(status).toBe(200);
    expect(body).toMatchObject({ deliveries: [
      { what: 'answer', state: 'waiting', reason: 'The service was not reached.', asker: 'Ada', place: '#C0DEV', chat: asked.chatId, nextAt: '2027-03-11T15:00:30.000Z' },
      { what: 'answer', state: 'delivered', reason: null, nextAt: null },
    ] });
    expect(JSON.stringify(body)).not.toMatch(/private number|Another one/);
    expect((await shown(asked.routeId, MEMBER)).status).toBe(403);
  });

  it('says in the thread and beside the chat that a file is too large, and sends it nowhere else', async () => {
    const asked = await ask();
    await sendFile(asked, 'report.md');
    await decide('approve');
    await eventually(() => expect(ledger(asked)).toEqual([['file:step', 'pending', null]]));
    rooms = () => ({ ...routeRoomOf('slack')!, sendFile: async () => 'too-large' });
    await server().pass();
    await server().pass();
    expect(texts()).toEqual(['The file `report.md` of Ops is too large for this chat, so it was not sent.']);
    expect(posted.flatMap(({ file }) => file ?? [])).toEqual([]);
    const { body } = await setup.deliveriesOfChat(OWNER, asked.chatId!);
    expect(body).toMatchObject({ deliveries: [{ what: 'line', state: 'delivered' }, { what: 'file', state: 'failed', reason: 'The service takes no file of this size. It went nowhere else. You find it in the chat.', nextAt: null }] });
    expect(JSON.stringify([body, posted])).not.toContain(FOLDER);
    expect((await setup.deliveriesOfChat(OWNER, 'mbc_other')).body).toEqual({ deliveries: [] });
    expect((await setup.deliveriesOfChat(MEMBER, asked.chatId!)).status).toBe(403);
  });

  it('sends nothing that was waiting, also after the same bot is connected again', async () => {
    const asked = await ask();
    await answer(asked, 'Done.');
    rooms = () => null;
    await server().pass();
    const open = await ask();
    expect((await setup.change(OWNER, asked.routeId, { action: 'disconnect', version: 1, operationId: op() })).status).toBe(200);
    expect(stopped).toEqual([open.messageId]);
    const again = await setup.connect(OWNER, OPS, { provider: 'slack', installationId: 'T1', places: [], anywhere: true, projectKey: 'overdeck', identity: null, requesters: [{ id: 'U0ADA', label: 'Ada' }], operationId: op() });
    expect(again.status).toBe(201);
    rooms = routeRoomOf;
    now += 3_600_000;
    await server().pass();
    await server().pass();
    expect(posted).toEqual([]);
    expect(ledger(asked)).toEqual([['answer', 'blocked', 'route-off']]);
    // A new message goes to a new chat of the new connection.
    const fresh = await ask();
    expect(fresh.routeId).not.toBe(asked.routeId);
    expect(fresh.chatId).not.toBe(asked.chatId);
  });
});

describe('a pull request', () => {
  const NOTES = [{ path: 'src/store.ts', line: 12, body: 'This can be null. @bob' }];
  const withNotes = `Two things, @acme/team.\n\n\`\`\`review-notes\n${JSON.stringify(NOTES)}\n\`\`\``;

  it('gets the notes on the commit that was asked about, then the answer, and the checks of that commit alone', async () => {
    revision = { head: HEAD, isCurrent: true, checks: 'running' };
    const asked = await ask(PULL);
    await answer(asked, withNotes);
    await server().pass();
    const [review, comment] = gitHubPosts.calls;
    expect(review).toMatchObject({ path: '/repos/acme/web/pulls/7/reviews', body: { commit_id: HEAD, event: 'COMMENT', comments: [{ path: 'src/store.ts', line: 12, side: 'RIGHT', body: 'This can be null. @\u200bbob' }] } });
    expect(comment!.path).toBe('/repos/acme/web/issues/7/comments');
    expect(comment!.body['body']).toMatch(/^<!-- overdeck-bot [0-9a-f]{12} -->\n\*\*Ops\*\*, commit `2222222`\n\nTwo things, @\u200bacme\/team\.$/);
    await server().pass();
    expect(gitHubPosts.calls).toHaveLength(2);
    revision = { head: HEAD, isCurrent: true, checks: 'passed' };
    await server().pass();
    await server().pass();
    expect(gitHubPosts.calls).toHaveLength(3);
    expect(gitHubPosts.calls[2]!.body['body']).toContain('The checks of commit `2222222`, which Ops wrote about, have passed.');
  });

  it('says nothing about checks once there is a newer commit, and puts refused notes into words', async () => {
    revision = { head: HEAD, isCurrent: true, checks: 'running' };
    gitHubPosts.refuse = '/reviews';
    const asked = await ask(PULL);
    await answer(asked, withNotes);
    await server().pass();
    await server().pass();
    expect(gitHubPosts.calls.map(({ body }) => String(body['body']))).toEqual([expect.stringContaining('Two things'), expect.stringContaining('`src/store.ts`, line 12: This can be null.')]);
    revision = { head: HEAD, isCurrent: false, checks: 'unknown' };
    await server().pass();
    expect(ledger(asked)).toContainEqual(['checks', 'blocked', 'older-head']);
    expect(gitHubPosts.calls).toHaveLength(2);
  });

  it('leaves a block of notes that is not as asked for in the answer', () => {
    for (const block of ['not json', '[]', '[{"path":"a","line":0,"body":"x"}]', JSON.stringify(Array.from({ length: 11 }, () => NOTES[0]))]) {
      const text = `Hm.\n\`\`\`review-notes\n${block}\n\`\`\``;
      expect(reviewNotesIn(text)).toEqual({ text, notes: [] });
    }
  });
});

describe('Linear', () => {
  it('sends the same id with each try, and looks for it before the next one', async () => {
    const { setLinearRouteRoom } = await import('../routes-rooms.js');
    const bodies: { query: string; variables: { id?: string; input?: { id: string; agentSessionId: string; content: { type: string; body: string } } } }[] = [];
    const fetchFn = async (_url: unknown, init: { body: string }) => {
      const sent = JSON.parse(init.body) as (typeof bodies)[number];
      bodies.push(sent);
      if (bodies.length === 1) throw new Error('connection reset');
      const found = { agentActivities: { nodes: [{ id: sent.variables.id }] } };
      return new Response(JSON.stringify({ data: found }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    vi.stubGlobal('fetch', fetchFn);
    setLinearRouteRoom({ withToken: async (_provider: string, _id: string, run: (token: never) => Promise<unknown>) => run({ accessToken: 't', appUserId: 'app' } as never) } as never);
    try {
      const asked = await ask(LINEAR);
      await answer(asked, 'Done.');
      await server().pass();
      expect(ledger(asked)).toEqual([['answer', 'unknown', 'cannot-tell']]);
      now += 30_000;
      await server().pass();
      expect(ledger(asked)).toEqual([['answer', 'delivered', null]]);
      expect(bodies).toHaveLength(2);
      expect(bodies[0]!.variables.input).toMatchObject({ agentSessionId: 'session-1', content: { type: 'response' } });
      expect(bodies[1]!.variables.id).toBe(bodies[0]!.variables.input!.id);
    } finally {
      setLinearRouteRoom(null);
      vi.unstubAllGlobals();
    }
  });
});
