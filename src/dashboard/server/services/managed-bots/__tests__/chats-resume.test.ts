/** PAN-8188 WI-2: messages to the agent and answers back, across restarts and changes of the agent. The database and the broker are real, the agent is a fake. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MANAGED_BOT_REQUEST_MAX, type ManagedBotChatAction, type ManagedBotRuntime } from '@overdeck/contracts';

import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { RelayMessage } from '../../delegation-conversations.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8188-resume-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot, setManagedBotState } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { getManagedBotChat, getManagedBotChatMessage, insertManagedBotChatMessage } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { writeManagedBotLaunchContext } = await import('../../../../../lib/overdeck/managed-bot-context.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const conversations = await import('../../../../../lib/overdeck/conversations.js');
const { listStartMessages } = await import('../../../../../lib/overdeck/conversation-scheduled-messages.js');
const { beginStartAttempt, claimKeptMessages, failStart, finishStart } = await import('../../../../../lib/overdeck/kept-start.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } = await import('../authority-effects.js');
const { bindingManagedBotChats, defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { defaultManagedBotResumeDeps, resumeManagedBotChats } = await import('../chats-resume.js');
const { storageManagedBotMemory } = await import('../memory-storage.js');
const { isManagedBotSession } = await import('../../../managed-bot-chat-fence.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const T0 = Date.parse('2026-12-31T12:00:00.000Z');
const OPS = `mb_${'a'.repeat(32)}`;
const SONNET: ManagedBotRuntime = { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' };
const OWNER: DashboardCredential = { kind: 'root-session' };
const member = (id: string): DashboardCredential => ({ kind: 'member', tokenId: `t-${id}`, userId: id, orgId: 'org', login: id, scopes: [] });
const [ADA, BOB] = [member('ada'), member('bob')];

let now: number;
let operations = 0;
const op = (): string => `operation-${++operations}`;

/** The agents behind the conversations, as their transcripts and their terminals show them. */
interface FakeAgent { alive: boolean; rows: RelayMessage[]; turnEnded: boolean; limitedUntil: number | null }
let agents: Map<string, FakeAgent>;
let log: string[];
/** What the terminal does with the next message. */
let terminal: 'takes it' | 'dies after' | 'dies before' | 'refuses' | 'asks something';
let transcripts: boolean;
/** The agent does not stop when it is told to. */
let stopFails: boolean;

const agentOf = (name: string): FakeAgent => {
  if (!agents.has(name)) agents.set(name, { alive: false, rows: [], turnEnded: true, limitedUntil: null });
  return agents.get(name)!;
};
const row = (role: string, text: string): RelayMessage => ({ role, text, createdAt: new Date(now).toISOString() });
function typed(name: string, text: string): void {
  Object.assign(agentOf(name), { turnEnded: false });
  agentOf(name).rows.push(row('user', text));
}

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const stopConversation = async (name: string) => {
  log.push(`stop ${name}`);
  if (stopFails) throw new Error('the agent still runs');
  agentOf(name).alive = false;
  conversations.markConversationEnded(name);
};
/** One run of the server. A second one shares only the database and the agents with the first. */
const server = () => {
  const effects = effectsManagedBotAuthority(admission, { ...defaultManagedBotEffectsDeps(() => now), projectForbids: () => false });
  const resume = resumeManagedBotChats(admission, effects, {
    ...defaultManagedBotResumeDeps(),
    now: () => now,
    selfId: async () => HERE,
    workingDirectory: async () => TEST_HOME,
    launchConversation: () => undefined,
    isAlive: async ({ name }) => agentOf(name).alive,
    resume: async (name, runtime) => {
      log.push(`resume ${name} ${runtime.model}`);
      agentOf(name).alive = true;
      conversations.markConversationActive(name);
      return { status: 200, body: null };
    },
    message: async (name, text, steer) => {
      log.push(`${steer ? 'steer' : 'send'} ${name}`);
      if (terminal === 'refuses') return { status: 502, body: { deliveryUnknown: false } };
      if (terminal === 'asks something') return { status: 409, body: { deliveryUnknown: false } };
      if (terminal !== 'dies before') typed(name, text);
      if (terminal === 'takes it') return { status: 200, body: { ok: true } };
      agentOf(name).alive = false;
      throw new Error('the server stopped here');
    },
    stopConversation,
    hasTranscript: async () => transcripts,
    evidence: async ({ name }, mark) => (transcripts ? (agentOf(name).rows.some(({ role, text }) => role === 'user' && text.includes(mark)) ? 'delivered' : 'absent') : 'unknown'),
    limitedUntil: async ({ name }) => agentOf(name).limitedUntil,
    readers: {
      activity: async (name) => ({ kind: 'read', isWorking: !agentOf(name).turnEnded, turnEnded: agentOf(name).turnEnded, lastMessageId: String(agentOf(name).rows.length) }),
      recentMessages: async (name) => agentOf(name).rows,
    },
    canRun: () => true,
    isDraining: () => false,
    toHost: async () => { throw new Error('no other computer in this test'); },
  });
  const chats = bindingManagedBotChats(admission, { ...defaultManagedBotChatsDeps(resume.wake), now: () => now, selfId: async () => HERE, stopConversation });
  return { chats, resume };
};
let current: ReturnType<typeof server>;

const open = async (who: DashboardCredential, body: Record<string, unknown>): Promise<string> => ((await current.chats.open(who, OPS, body)).body as any).chat.id;
const send = async (who: DashboardCredential, chat: string, text: string): Promise<string> => ((await current.chats.send(who, chat, { text, operationId: op() })).body as any).message.id;
const messages = async (who: DashboardCredential, chat: string): Promise<any[]> => ((await current.chats.read(who, chat, new URLSearchParams())).body as any).messages;
const texts = async (who: DashboardCredential, chat: string) => (await messages(who, chat)).map(({ from, text }) => `${from}: ${text}`);
const statusOf = (id: string): string => {
  const { status, code } = getManagedBotChatMessage(id)!;
  return code === null ? status! : `${status} ${code}`;
};
const act = (who: DashboardCredential, chat: string, action: ManagedBotChatAction) => current.resume.act(who, chat, action);
const sessionOf = (chat: string): string => getManagedBotChat(chat)!.conversation!;
const sent = (kind = 'send') => log.filter((line) => line.startsWith(kind)).length;
/** Lets enough time go by that everything is due, and looks. */
async function settle(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    now += 31_000;
    await current.resume.pass();
  }
}
/** What the start driver does: it launches the agent and hands over the first message. */
function launch(chat: string): string {
  const name = sessionOf(chat);
  const token = beginStartAttempt(name)!;
  const [first] = claimKeptMessages(name, token);
  typed(name, first!.text);
  agentOf(name).alive = true;
  finishStart(name, token);
  return first!.text;
}
function says(chat: string, text: string): void {
  agentOf(sessionOf(chat)).rows.push(row('assistant', text));
  agentOf(sessionOf(chat)).turnEnded = true;
}
/** One whole turn. */
async function turn(who: DashboardCredential, chat: string, question: string, answer: string): Promise<string> {
  const id = await send(who, chat, question);
  await settle(1);
  if (conversations.getConversationByName(sessionOf(chat))!.awaitingStart) launch(chat);
  await settle(1);
  says(chat, answer);
  await settle(1);
  expect(statusOf(id)).toBe('answered');
  return id;
}
function setRuntime(runtime: Partial<ManagedBotRuntime>): void {
  getOverdeckDatabase().prepare('UPDATE managed_bots SET harness = COALESCE(?, harness), model = COALESCE(?, model), revision = revision + 1').run(runtime.harness ?? null, runtime.model ?? null);
}
function grant(id: string, rights: readonly ('view' | 'request' | 'reply' | 'stop')[] = ['view', 'request', 'reply']): void {
  authority.insertManagedBotGrant({ id: `mbg_${id}`, botId: OPS, principal: { kind: 'member', id: `org/${id}`, label: id }, rights: [...rights], projects: null }, null, now);
}

beforeEach(() => {
  now = T0;
  agents = new Map();
  log = [];
  terminal = 'takes it';
  transcripts = true;
  stopFails = false;
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, file), { force: true });
  insertManagedBot({
    id: OPS, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', purpose: 'Watch the releases', avatar: 'bot',
    runtime: SONNET, projects: ['overdeck'], skills: [],
  }, { id: op(), fingerprint: 'ops' }, T0);
  current = server();
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});
vi.mock('../../../../../lib/overdeck/managed-bot-authority-records.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../lib/overdeck/managed-bot-authority-records.js')>();
  return {
    ...actual,
    startManagedBotJob: (...args: Parameters<typeof actual.startManagedBotJob>) => {
      const access = actual.startManagedBotJob(...args);
      if (access.ok) actual.confirmManagedBotBoundary(args[1]);
      return access;
    },
  };
});

describe('resume.ac1', () => {
  it('goes on in the same Home with its history and the same rights after another agent was chosen', async () => {
    grant('ada');
    const home = await open(ADA, { kind: 'home' });
    await turn(ADA, home, 'My build is called Heron', 'Noted, Heron');
    const [before, job] = [sessionOf(home), getManagedBotChat(home)!.jobId!];
    const side = await open(ADA, { kind: 'side', thread: 'task-1' });
    await turn(ADA, side, 'Look at the docs', 'They are fine');
    const sideSession = sessionOf(side);

    // Chosen while a turn runs: that turn ends with the agent it began with.
    const running = await send(ADA, home, 'What is it called?');
    await settle(1);
    setRuntime({ harness: 'codex', model: 'gpt-5.5' });
    await settle(1);
    expect(sessionOf(home)).toBe(before);
    says(home, 'Heron');
    await settle(1);
    expect((await messages(ADA, home)).find(({ id }) => id === running).status).toBe('answered');

    await send(ADA, home, 'And now?');
    await settle(1);
    const next = sessionOf(home);
    expect(next).not.toBe(before);
    expect(conversations.getConversationByName(next)).toMatchObject({ harness: 'codex', model: 'gpt-5.5', bareContext: true });
    expect(log).toContain(`stop ${before}`);
    // The new agent knows what the chat shows, and the chat shows all of it.
    const [first] = listStartMessages(next);
    expect(first!.text).toMatch(/My build is called Heron[\s\S]*You: Noted, Heron[\s\S]*You: Heron[\s\S]*And now\?$/);
    launch(home);
    await settle(1);
    says(home, 'Still Heron');
    await settle(1);
    expect(await texts(ADA, home)).toEqual([
      'person: My build is called Heron', 'bot: Noted, Heron', 'person: What is it called?', 'bot: Heron', 'person: And now?', 'bot: Still Heron',
    ]);
    // Another job, for the same person and with the same rights.
    const [old, fresh] = [authority.getManagedBotJob(job)!, authority.getManagedBotJob(getManagedBotChat(home)!.jobId!)!];
    expect(old.status).toBe('stopped');
    expect(fresh).toMatchObject({ principal: old.principal, projectKey: old.projectKey, rights: old.rights, status: 'running' });

    // The side chat keeps its agent.
    await turn(ADA, side, 'Look again', 'Still fine');
    expect(sessionOf(side)).toBe(sideSession);
    expect(getManagedBotChat(side)!.runtime).toEqual(SONNET);
  });

  it('resumes the same session when only the model is another one', async () => {
    const home = await open(OWNER, { kind: 'home' });
    await turn(OWNER, home, 'Hello', 'Hi');
    const session = sessionOf(home);
    setRuntime({ model: 'claude-opus-5-6' });
    await turn(OWNER, home, 'Who are you?', 'Ops');
    expect(sessionOf(home)).toBe(session);
    expect(log.slice(-3)).toEqual([`stop ${session}`, `resume ${session} claude-opus-5-6`, `send ${session}`]);
  });

  it('tells a running session about new instructions between two turns, and only then (PAN-8189)', async () => {
    const memory = storageManagedBotMemory(admission, { now: () => now, selfId: async () => HERE });
    const home = await open(OWNER, { kind: 'home' });
    await turn(OWNER, home, 'Hello', 'Hi');
    const session = sessionOf(home);
    await writeManagedBotLaunchContext({ kind: 'conversation', id: session }, now);
    await turn(OWNER, home, 'Still there?', 'Yes');
    expect(sent('stop')).toBe(0);

    const running = await send(OWNER, home, 'Take your time');
    await settle(1);
    expect((await memory.add(OWNER, OPS, { kind: 'instructions', text: 'Answer in French', operationId: op() })).status).toBe(201);
    await settle(1);
    expect(sent('stop')).toBe(0);
    says(home, 'Done');
    await settle(1);
    expect(statusOf(running)).toBe('answered');

    await turn(OWNER, home, 'Who are you?', 'Ops');
    expect(sessionOf(home)).toBe(session);
    expect(log.slice(-3)).toEqual([`stop ${session}`, `resume ${session} ${SONNET.model}`, `send ${session}`]);
  });

  it('changes the model also when the message first had to wait for the account', async () => {
    const home = await open(OWNER, { kind: 'home' });
    await turn(OWNER, home, 'Hello', 'Hi');
    const session = sessionOf(home);
    setRuntime({ model: 'claude-opus-5-6' });
    agentOf(session).limitedUntil = now + 600_000;
    const id = await send(OWNER, home, 'Who are you?');
    await settle(1);
    expect(statusOf(id)).toBe('waiting quota');
    // It still runs with the first model.
    expect(getManagedBotChat(home)!.runtime.model).toBe(SONNET.model);
    agentOf(session).limitedUntil = null;
    now += 600_000;
    await settle(1);
    expect(log.slice(-3)).toEqual([`stop ${session}`, `resume ${session} claude-opus-5-6`, `send ${session}`]);
    expect(getManagedBotChat(home)!.runtime.model).toBe('claude-opus-5-6');
  });

  it('takes a transcript whose file is gone for lost', async () => {
    const { hasTranscript } = defaultManagedBotResumeDeps();
    conversations.createConversation({ name: 'talk', tmuxSession: 'conv-talk', cwd: TEST_HOME, claudeSessionId: '33333333-3333-4333-8333-333333333333', harness: 'claude-code', model: SONNET.model });
    const conversation = conversations.getConversationByName('talk')!;
    const { resolveSessionFile } = await import('../../../../../lib/overdeck/conversation-reads.js');
    const file = (await resolveSessionFile(conversation))!;
    expect(file).toContain('33333333-3333-4333-8333-333333333333');
    expect(await hasTranscript(conversation)).toBe(false);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{}\n');
    expect(await hasTranscript(conversation)).toBe(true);
  });

  it('opens a closed side chat again and goes on in it', async () => {
    grant('ada');
    for (const [who, isSameSession] of [[OWNER, true], [ADA, false]] as const) {
      const side = await open(who, { kind: 'side', thread: 'task-1' });
      const waiting = await send(who, side, 'First');
      const revision = () => getManagedBotChat(side)!.revision;
      expect((await act(who, side, { action: 'close', revision: revision() })).body).toMatchObject({ code: 'chat-busy' });
      await act(who, side, { action: 'cancel', message: waiting });
      await turn(who, side, 'Remember Heron', 'I will');
      const session = sessionOf(side);
      const seen = revision();
      expect((await act(who, side, { action: 'close', revision: seen - 1 })).body).toMatchObject({ code: 'changed' });
      expect((await act(who, side, { action: 'close', revision: seen })).status).toBe(200);
      // The same request again changes nothing.
      expect((await act(who, side, { action: 'close', revision: seen })).status).toBe(200);
      expect(agentOf(session).alive).toBe(false);
      expect((await current.chats.send(who, side, { text: 'Hello?', operationId: op() })).body).toMatchObject({ code: 'chat-closed' });
      expect(await texts(who, side)).toHaveLength(3);
      await act(who, side, { action: 'reopen', revision: revision() });
      await turn(who, side, 'What did I say?', 'Heron');
      // Only the operator has no limit of open jobs. Everybody else gives the job back and starts another one.
      expect(sessionOf(side) === session).toBe(isSameSession);
    }
  });

  it('starts another session when the old one is lost, and tells it no more than everybody in the chat may read', async () => {
    grant('ada');
    const side = await open(OWNER, { kind: 'side', thread: 'task-1', project: 'overdeck' });
    await turn(OWNER, side, 'The hint is blue', 'Noted');
    await current.chats.invite(OWNER, side, { principal: { kind: 'member', id: 'org/ada' } });
    await turn(ADA, side, 'Hello from Ada', 'Hello Ada');
    expect(agentOf(sessionOf(side)).rows[0]!.text).not.toContain('blue');
    conversations.archiveConversation(sessionOf(side));
    await turn(OWNER, side, 'Still there?', 'Yes');
    const told = agentOf(sessionOf(side)).rows[0]!.text;
    expect(told).toContain('Hello from Ada');
    expect(told).not.toContain('blue');
  });

  it('keeps the job, the fence and the bare start through a /clear and a fork', async () => {
    const home = await open(OWNER, { kind: 'home' });
    await turn(OWNER, home, 'Hello', 'Hi');
    const before = sessionOf(home);
    const parent = conversations.getConversationByName(before)!;
    const cleared = conversations.createConversation({ name: `${before}-post-clear-1`, tmuxSession: parent.tmuxSession, cwd: TEST_HOME, claudeSessionId: 'after', harness: 'claude-code', model: SONNET.model });
    conversations.setClearedToConvId(before, cleared.id);
    conversations.createConversation({ name: 'successor', tmuxSession: 'conv-successor', cwd: TEST_HOME, claudeSessionId: 'fork', parentName: before });
    const { jobId } = getManagedBotChat(home)!;
    for (const name of [cleared.name, 'successor']) {
      expect(managedBotJobOfSession('conversation', name)).toBe(jobId);
      expect(isManagedBotSession(name)).toBe(true);
    }
    agentOf(cleared.name).alive = true;
    await turn(OWNER, home, 'Go on', 'Here I am');
    expect(sessionOf(home)).toBe(cleared.name);
  });
});

describe('resume.ac2', () => {
  let side: string;
  beforeEach(async () => {
    side = await open(OWNER, { kind: 'side', thread: 'task-1' });
    await turn(OWNER, side, 'Hello', 'Hi');
    log = [];
  });

  it('gives one answer to the thread that asked when the server starts again in the middle of the turn', async () => {
    const other = await open(OWNER, { kind: 'side', thread: 'task-2' });
    const id = await send(OWNER, side, 'Check the release');
    await settle(1);
    expect(statusOf(id)).toBe('running');
    current = server();
    await settle();
    says(side, 'It is ready');
    await settle();
    current = server();
    await settle();
    expect(await texts(OWNER, side)).toEqual(['person: Hello', 'bot: Hi', 'person: Check the release', 'bot: It is ready']);
    expect(await texts(OWNER, other)).toEqual([]);
    expect(sent()).toBe(1);
  });

  it('answers once when the server stopped after the answer was written and before it was noted', async () => {
    const id = await send(OWNER, side, 'Check the release');
    await settle(1);
    says(side, 'It is ready');
    await settle(1);
    const db = getOverdeckDatabase();
    // Once with the step done, and once with the step left in the middle.
    for (const effect of ['done', 'running']) {
      db.prepare("UPDATE managed_bot_effects SET status = ? WHERE operation_id LIKE ?").run(effect, `${id}%`);
      db.prepare("UPDATE managed_bot_chat_messages SET status = 'running' WHERE id = ?").run(id);
      current = server();
      await settle();
      expect(statusOf(id)).toBe('answered');
      expect((await texts(OWNER, side)).filter((line) => line === 'bot: It is ready')).toHaveLength(1);
    }
  });

  it('does not send a message again that arrived although nobody heard so', async () => {
    terminal = 'dies after';
    const id = await send(OWNER, side, 'Check the release');
    await settle(1);
    agentOf(sessionOf(side)).alive = true;
    terminal = 'takes it';
    current = server();
    await settle(1);
    expect(statusOf(id)).toBe('running');
    says(side, 'It is ready');
    await settle();
    expect(sent()).toBe(1);
    expect((await texts(OWNER, side)).at(-1)).toBe('bot: It is ready');
  });

  it('sends a message again only when the session is stopped and the transcript does not have it', async () => {
    terminal = 'dies before';
    const id = await send(OWNER, side, 'Check the release');
    await settle(1);
    terminal = 'takes it';
    current = server();
    await settle();
    expect(statusOf(id)).toBe('running');
    expect(sent()).toBe(2);
    expect(log.indexOf(`stop ${sessionOf(side)}`)).toBeLessThan(log.lastIndexOf(`send ${sessionOf(side)}`));
    expect(agentOf(sessionOf(side)).rows.filter(({ text }) => text.includes('Check the release'))).toHaveLength(1);
  });

  it('leaves a message to a person when nobody can tell whether it arrived', async () => {
    terminal = 'dies after';
    const id = await send(OWNER, side, 'Check the release');
    await settle(1);
    transcripts = false;
    current = server();
    await settle();
    expect(statusOf(id)).toBe('unknown cannot-tell');
    expect(sent()).toBe(1);
    transcripts = true;
    terminal = 'takes it';
    expect((await act(OWNER, side, { action: 'retry', message: id, attempt: 0 })).body).toMatchObject({ code: 'too-late' });
    // Two clicks are one retry.
    for (let click = 0; click < 2; click++) expect((await act(OWNER, side, { action: 'retry', message: id, attempt: 1 })).status).toBe(200);
    await settle(1);
    expect(sent()).toBe(2);
    expect((await act(OWNER, side, { action: 'retry', message: id, attempt: 1 })).body).toMatchObject({ code: 'too-late' });
  });

  it('asks again when the agent went away in the middle of its turn, and gives up after the third time', async () => {
    const id = await send(OWNER, side, 'Check the release');
    for (let lost = 0; lost < 3; lost++) {
      await settle(1);
      expect(statusOf(id)).toBe('running');
      agentOf(sessionOf(side)).alive = false;
      await settle(1);
    }
    expect(statusOf(id)).toBe('failed session-ended');
    expect(sent()).toBe(3);
  });

  it('never gives the chat what the agent wrote to the operator alone (PAN-8481)', async () => {
    const home = await open(OWNER, { kind: 'home' });
    const id = await send(OWNER, home, 'Paint the shed');
    await settle(1);
    launch(home);
    await settle(1);
    const agent = agentOf(sessionOf(home));
    agent.rows.push({ ...row('assistant', 'Red or blue?'), aside: true });
    agent.turnEnded = true;
    await settle();
    expect(statusOf(id)).toBe('running');
    expect(await texts(OWNER, home)).toHaveLength(1);
    says(home, 'The shed is blue');
    await settle(1);
    expect(statusOf(id)).toBe('answered');
    expect((await messages(OWNER, home)).map(({ text }) => text)).toEqual(['Paint the shed', 'The shed is blue']);
  });

  it('keeps messages in order, one turn after the other, unless a person steers', async () => {
    const [first, second, third] = [await send(OWNER, side, 'One'), await send(OWNER, side, 'Two'), await send(OWNER, side, 'Three')];
    await settle();
    expect([statusOf(first), statusOf(second), statusOf(third)]).toEqual(['running', 'waiting', 'waiting']);
    expect((await act(OWNER, side, { action: 'steer', message: third })).body).toMatchObject({ message: { status: 'running' } });
    await act(OWNER, side, { action: 'steer', message: third });
    expect([sent('send'), sent('steer')]).toEqual([1, 1]);
    says(side, 'One and three');
    await settle(1);
    expect([statusOf(first), statusOf(second), statusOf(third)]).toEqual(['answered', 'waiting', 'answered']);
    await settle(1);
    expect(statusOf(second)).toBe('running');
    // Nothing runs that a waiting message could go into.
    says(side, 'Two');
    await settle(1);
    const last = await send(OWNER, side, 'Four');
    expect((await act(OWNER, side, { action: 'steer', message: last })).body).toMatchObject({ code: 'too-late' });
  });

  it('keeps the answer of a turn that ended just before "Send now", and gives the message a turn of its own', async () => {
    const first = await send(OWNER, side, 'One');
    await settle(1);
    const second = await send(OWNER, side, 'Two');
    says(side, 'Answer one');
    // No look at the chat has seen the end of the turn yet.
    expect((await act(OWNER, side, { action: 'steer', message: second })).body).toMatchObject({ code: 'too-late' });
    expect([statusOf(first), statusOf(second), sent('steer')]).toEqual(['answered', 'waiting', 0]);
    await settle(1);
    expect(statusOf(second)).toBe('running');
    says(side, 'Answer two');
    await settle(1);
    expect((await texts(OWNER, side)).filter((line) => line.startsWith('bot')).slice(-2)).toEqual(['bot: Answer one', 'bot: Answer two']);
  });

  it('gives a message once when "Send now" and the look at the chat come together', async () => {
    const first = await send(OWNER, side, 'One');
    await settle(1);
    const second = await send(OWNER, side, 'Two');
    says(side, 'Answer one');
    now += 31_000;
    await Promise.all([current.resume.pass(), act(OWNER, side, { action: 'steer', message: second }), current.resume.pass()]);
    await settle(1);
    expect([statusOf(first), statusOf(second)]).toEqual(['answered', 'running']);
    expect(agentOf(sessionOf(side)).rows.filter(({ role, text }) => role === 'user' && text.endsWith('Two'))).toHaveLength(1);
    expect((await texts(OWNER, side)).filter((line) => line === 'bot: Answer one')).toHaveLength(1);
  });

  it('brings a long answer whole, and says so when a message cannot hold it', async () => {
    const long = `${'word '.repeat(3000)}end`;
    await turn(OWNER, side, 'Tell me all', long);
    expect((await messages(OWNER, side)).at(-1).text).toBe(long);
    await turn(OWNER, side, 'And more', 'x'.repeat(MANAGED_BOT_REQUEST_MAX + 1));
    const { text } = (await messages(OWNER, side)).at(-1);
    expect(text).toHaveLength(MANAGED_BOT_REQUEST_MAX);
    expect(text).toMatch(/x…\n\n\(The answer is longer than a message can be\. Ask the bot for the rest\.\)$/);
  });

  it('ends a turn on request and goes on with the next message; a cancelled one never runs', async () => {
    const [first, second, third] = [await send(OWNER, side, 'One'), await send(OWNER, side, 'Two'), await send(OWNER, side, 'Three')];
    await settle(1);
    await act(OWNER, side, { action: 'cancel', message: second });
    expect((await act(OWNER, side, { action: 'cancel', message: first })).body).toMatchObject({ code: 'too-late' });
    const session = sessionOf(side);
    expect((await act(OWNER, side, { action: 'interrupt', message: first })).status).toBe(200);
    expect(statusOf(first)).toBe('cancelled interrupted');
    await settle(1);
    expect(statusOf(third)).toBe('running');
    // A late second click does not end the turn that runs now.
    await act(OWNER, side, { action: 'interrupt', message: first });
    expect(statusOf(third)).toBe('running');
    expect(sessionOf(side)).toBe(session);
    expect(agentOf(session).rows.some(({ text }) => text.endsWith('Two'))).toBe(false);
  });

  it('says that the agent could not be stopped, keeps its message, and stops it on the next try', async () => {
    const id = await send(OWNER, side, 'One');
    await settle(1);
    stopFails = true;
    expect(await act(OWNER, side, { action: 'interrupt', message: id })).toMatchObject({ status: 503, body: { code: 'stop-failed' } });
    expect(statusOf(id)).toBe('running');
    expect((await act(OWNER, side, { action: 'close', revision: getManagedBotChat(side)!.revision })).body).toMatchObject({ code: 'chat-busy' });
    stopFails = false;
    expect((await act(OWNER, side, { action: 'interrupt', message: id })).status).toBe(200);
    expect(statusOf(id)).toBe('cancelled interrupted');
    expect(sent('stop')).toBe(2);
    expect(agentOf(sessionOf(side)).alive).toBe(false);
  });

  it('gives the answer of a turn that could not be stopped', async () => {
    const id = await send(OWNER, side, 'One');
    await settle(1);
    stopFails = true;
    await act(OWNER, side, { action: 'interrupt', message: id });
    says(side, 'Done anyway');
    await settle(1);
    expect(statusOf(id)).toBe('answered');
    expect((await texts(OWNER, side)).at(-1)).toBe('bot: Done anyway');
  });

  it('closes no chat over an agent that still runs', async () => {
    const close = () => act(OWNER, side, { action: 'close', revision: getManagedBotChat(side)!.revision });
    stopFails = true;
    expect(await close()).toMatchObject({ status: 503, body: { code: 'stop-failed' } });
    expect(getManagedBotChat(side)!.closedAtMs).toBeNull();
    stopFails = false;
    expect((await close()).status).toBe(200);
    expect(getManagedBotChat(side)!.closedAtMs).not.toBeNull();
  });

  it('waits while the account is at its limit or the bot is paused, and says so', async () => {
    const id = await send(OWNER, side, 'Check the release');
    await settle(1);
    says(side, 'You have hit your limit');
    agentOf(sessionOf(side)).limitedUntil = now + 600_000;
    await settle(2);
    expect(statusOf(id)).toBe('waiting quota');
    now += 600_000;
    await settle(1);
    agentOf(sessionOf(side)).limitedUntil = null;
    says(side, 'It is ready');
    await settle(1);
    expect((await texts(OWNER, side)).slice(2)).toEqual(['person: Check the release', 'bot: It is ready']);

    const next = await send(OWNER, side, 'And now?');
    setManagedBotState(OPS, 1, 'pause', { id: op(), fingerprint: 'pause' }, now);
    await settle(1);
    expect(statusOf(next)).toBe('waiting bot-unavailable');
    setManagedBotState(OPS, 2, 'resume', { id: op(), fingerprint: 'resume' }, now);
    await settle(1);
    expect(statusOf(next)).toBe('running');
  });

  it('retries what surely did not arrive three times, and never counts a question of the agent', async () => {
    terminal = 'asks something';
    const id = await send(OWNER, side, 'Check the release');
    await settle(5);
    expect(statusOf(id)).toBe('waiting');
    log = [];
    terminal = 'refuses';
    await settle(5);
    expect(statusOf(id)).toBe('failed not-delivered');
    expect(sent()).toBe(3);
  });

  it('says when the first start failed, and starts over on request', async () => {
    const chat = await open(OWNER, { kind: 'side', thread: 'task-3' });
    const id = await send(OWNER, chat, 'Hello');
    await settle(1);
    const name = sessionOf(chat);
    failStart(name, beginStartAttempt(name)!, 'no such program');
    await settle(1);
    expect(statusOf(id)).toBe('failed start-failed');
    expect(getManagedBotChat(chat)!.conversation).toBeNull();
    await act(OWNER, chat, { action: 'retry', message: id, attempt: 1 });
    await settle(1);
    launch(chat);
    await settle(1);
    expect(statusOf(id)).toBe('running');
    expect(sessionOf(chat)).not.toBe(name);
  });

  it('stops the agent and gives no answer when the access was taken away during the turn', async () => {
    grant('ada');
    const home = await open(ADA, { kind: 'home' });
    await send(ADA, home, 'Hello');
    await settle(1);
    launch(home);
    await settle(1);
    const session = sessionOf(home);
    authority.revokeManagedBotGrant('mbg_ada', now);
    agentOf(session).rows.push(row('assistant', 'Too late'));
    agentOf(session).turnEnded = true;
    stopFails = true;
    await settle();
    expect(agentOf(session).alive).toBe(true);
    // Whatever stood in the way, the next look tries again.
    stopFails = false;
    await settle();
    expect(agentOf(session).alive).toBe(false);
    expect(getManagedBotChat(home)!.conversation).toBeNull();
    expect(getOverdeckDatabase().prepare("SELECT status, code FROM managed_bot_chat_messages WHERE chat_id = ? ORDER BY seq").all(home)).toEqual([{ status: 'failed', code: 'job-stopped' }]);
  });

  it('does not give the bot what a guest wrote who has lost the access or was taken out meanwhile', async () => {
    grant('ada');
    grant('bob');
    const chat = await open(OWNER, { kind: 'side', thread: 'task-5', project: 'overdeck' });
    for (const id of ['ada', 'bob']) await current.chats.invite(OWNER, chat, { principal: { kind: 'member', id: `org/${id}` } });
    const first = await send(OWNER, chat, 'One');
    await settle(1);
    launch(chat);
    await settle(1);
    const [ada, bob, own] = [await send(ADA, chat, 'From Ada'), await send(BOB, chat, 'From Bob'), await send(OWNER, chat, 'Mine')];
    authority.revokeManagedBotGrant('mbg_ada', now);
    expect((await act(OWNER, chat, { action: 'steer', message: ada })).body).toMatchObject({ code: 'too-late' });
    await current.chats.remove(OWNER, chat, { principal: { kind: 'member', id: 'org/bob' } });
    await settle(1);
    expect([statusOf(first), statusOf(ada), statusOf(bob), statusOf(own)]).toEqual(['running', 'failed author-left', 'failed author-left', 'waiting']);
    says(chat, 'Done');
    await settle(2);
    expect(statusOf(own)).toBe('running');
    expect(agentOf(sessionOf(chat)).rows.some(({ role, text }) => role === 'user' && text.includes('From '))).toBe(false);
  });

  it('keeps an answer for the operator when the person may not have it without asking', async () => {
    grant('ada', ['view', 'request']);
    const home = await open(ADA, { kind: 'home' });
    const id = await send(ADA, home, 'Hello');
    await settle(1);
    launch(home);
    await settle(1);
    says(home, 'The plan is secret');
    await settle(1);
    expect(await messages(ADA, home)).toMatchObject([{ id, status: 'answered', code: 'answer-waits' }]);
  });

  it('lets the owner of the chat stop, cancel and repeat a message of Overdeck, and nobody else (PAN-8190)', async () => {
    for (const id of ['ada', 'bob']) grant(id);
    const side = await open(ADA, { kind: 'side', thread: 'task-1' });
    await turn(ADA, side, 'Hello', 'Hi');
    await current.chats.invite(ADA, side, { principal: { kind: 'member', id: 'org/bob' } });
    const tell = (id: string): string => {
      insertManagedBotChatMessage({ id, chat: getManagedBotChat(side)!, author: null, text: `News ${id}`, files: [], title: 'News' }, { id: op(), fingerprint: id }, now);
      return id;
    };
    const waiting = tell('mbm_news_1');
    expect((await act(BOB, side, { action: 'cancel', message: waiting })).body).toMatchObject({ code: 'unknown-message' });
    expect((await act(ADA, side, { action: 'cancel', message: waiting })).body).toMatchObject({ message: { status: 'cancelled', mine: false } });

    const running = tell('mbm_news_2');
    await settle(1);
    launch(side);
    await settle(1);
    expect(statusOf(running)).toBe('running');
    expect((await act(BOB, side, { action: 'interrupt', message: running })).status).toBe(404);
    expect((await act(ADA, side, { action: 'interrupt', message: running })).status).toBe(200);
    expect(statusOf(running)).toBe('cancelled interrupted');

    const failed = tell('mbm_news_3');
    terminal = 'refuses';
    await settle(5);
    expect(statusOf(failed)).toMatch(/^failed/);
    terminal = 'takes it';
    const { attempt } = getManagedBotChatMessage(failed)!;
    expect((await act(BOB, side, { action: 'retry', message: failed, attempt })).status).toBe(404);
    expect((await act(ADA, side, { action: 'retry', message: failed, attempt })).body).toMatchObject({ message: { status: 'waiting' } });
  });

  it('lets only the author and the owner touch a message, and only the owner change the chat', async () => {
    grant('ada');
    grant('bob');
    const chat = await open(OWNER, { kind: 'side', thread: 'task-4', project: 'overdeck' });
    for (const id of ['ada', 'bob']) await current.chats.invite(OWNER, chat, { principal: { kind: 'member', id: `org/${id}` } });
    const id = await send(ADA, chat, 'Hello');
    expect((await act(BOB, chat, { action: 'cancel', message: id })).body).toMatchObject({ code: 'unknown-message' });
    expect((await act(ADA, side, { action: 'cancel', message: id })).body).toMatchObject({ code: 'unknown-chat' });
    const { revision } = getManagedBotChat(chat)!;
    for (const action of [{ action: 'rename', title: 'Mine', revision }, { action: 'close', revision }] as const) expect((await act(ADA, chat, action)).status).toBe(404);
    expect((await act(OWNER, chat, { action: 'rename', title: 'Release', revision })).body).toMatchObject({ chat: { title: 'Release', unread: 1 } });
    expect((await act(OWNER, chat, { action: 'seen', seq: Number.MAX_SAFE_INTEGER })).body).toMatchObject({ chat: { unread: 0 } });
    expect((await act(OWNER, chat, { action: 'cancel', message: id })).body).toMatchObject({ message: { status: 'cancelled' } });
  });
});
