/** PAN-8188: a bot on a linked computer. Two computers with a database each; the link between them and the agent are fakes. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ManagedBotChatAction } from '@overdeck/contracts';

import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { RelayMessage } from '../../delegation-conversations.js';
import type { ManagedBotHostRequest } from '../chats-away.js';

// Each step opens the database of the other computer, which takes seconds on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

const HOMES = { desk: mkdtempSync(join(tmpdir(), 'pan-8188-desk-')), laptop: mkdtempSync(join(tmpdir(), 'pan-8188-laptop-')) };
type Computer = keyof typeof HOMES;
vi.stubEnv('OVERDECK_HOME', HOMES.desk);
vi.stubEnv('HOME', HOMES.desk);

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot, listManagedBots, setManagedBotState } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { getManagedBotChat, getManagedBotChatMessage } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { writeManagedBotLaunchContext } = await import('../../../../../lib/overdeck/managed-bot-context.js');
const { listManagedBotMemory } = await import('../../../../../lib/overdeck/managed-bot-memory-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const conversations = await import('../../../../../lib/overdeck/conversations.js');
const { beginStartAttempt, claimKeptMessages, finishStart } = await import('../../../../../lib/overdeck/kept-start.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } = await import('../authority-effects.js');
const { bindingManagedBotChats, defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { hostManagedBotChats } = await import('../chats-host.js');
const { storageManagedBotMemory } = await import('../memory-storage.js');
const { defaultManagedBotResumeDeps, resumeManagedBotChats } = await import('../chats-resume.js');
const { deleteManagedBotChat, deletingManagedBotRooms } = await import('../rooms-delete.js');

const IDS: Record<Computer, string> = { desk: '11111111-1111-4111-8111-111111111111', laptop: '22222222-2222-4222-8222-222222222222' };
const OPS = `mb_${'a'.repeat(32)}`;
const OWNER: DashboardCredential = { kind: 'root-session' };
const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
const machine = (environmentId: string, actor: 'operator' | { agentId: string } = 'operator'): DashboardCredential =>
  ({ kind: 'machine', tokenId: 't', environmentId, scopes: ['operate', 'read:state'], actor, access: 'operator' });

let now: number;
let operations = 0;
const op = (): string => `operation-${++operations}`;
/** What the link does with the next request. `lost answer`: the laptop has it, and nobody hears so. */
let link: 'online' | 'offline' | 'lost answer' | 'old version' | 'no context';
/** The agent there asks somebody something, so its terminal takes no message now. */
let isAsking: boolean;
let agents: Map<string, { alive: boolean; turnEnded: boolean; rows: RelayMessage[] }>;
let log: string[];

const agentOf = (name: string) => {
  if (!agents.has(name)) agents.set(name, { alive: false, turnEnded: true, rows: [] });
  return agents.get(name)!;
};
const row = (role: string, text: string): RelayMessage => ({ role, text, createdAt: new Date(now).toISOString() });
function typed(name: string, text: string): void {
  Object.assign(agentOf(name), { alive: true, turnEnded: false });
  agentOf(name).rows.push(row('user', text));
}

/** Runs something on this computer: everything below reads the database of `OVERDECK_HOME`. */
async function on<T>(computer: Computer, run: () => T | Promise<T>): Promise<T> {
  const before = process.env['OVERDECK_HOME'];
  closeOverdeckDatabase();
  vi.stubEnv('OVERDECK_HOME', HOMES[computer]);
  try {
    return await run();
  } finally {
    closeOverdeckDatabase();
    vi.stubEnv('OVERDECK_HOME', before);
  }
}

const toLaptop: ManagedBotHostRequest = async (hostId, method, path, body) => {
  expect(hostId).toBe(IDS.laptop);
  if (link === 'offline') return 'away';
  if (link === 'old version') return { status: 404, json: { error: 'Not found' } };
  // A version that does not know the field.
  if (link === 'no context' && method === 'POST' && 'context' in (body as object)) return { status: 400, json: { error: 'this is not a turn of a managed bot', code: 'invalid-request' } };
  const { pathname, searchParams } = new URL(path, 'http://laptop.invalid');
  const door = pathname.split('/')[5]!;
  log.push(`${method} ${door === 'stop' || door === 'delete' ? door : 'turn'}`);
  const answer = await on('laptop', () => {
    if (method === 'GET') return laptop.host.state(machine(IDS.desk), pathname.split('/')[5]!, Number(searchParams.get('attempt')));
    // Through JSON, as on the wire.
    const sent = JSON.parse(JSON.stringify(body)) as unknown;
    if (pathname.endsWith('/delete')) return laptop.host.remove(machine(IDS.desk), sent);
    return pathname.endsWith('/stop') ? laptop.host.stop(machine(IDS.desk), sent) : laptop.host.turn(machine(IDS.desk), sent);
  });
  if (link === 'lost answer' && method === 'POST') throw new Error('socket hang up');
  return { status: answer.status, json: answer.body };
};

const computer = (which: Computer) => {
  const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => IDS[which], jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
  const effects = effectsManagedBotAuthority(admission, { ...defaultManagedBotEffectsDeps(() => now), projectForbids: () => false });
  const stopConversation = async (name: string) => {
    expect(which).toBe('laptop');
    log.push(`stop ${name}`);
    agentOf(name).alive = false;
    conversations.markConversationEnded(name);
  };
  const resume = resumeManagedBotChats(admission, effects, {
    ...defaultManagedBotResumeDeps(),
    now: () => now,
    selfId: async () => IDS[which],
    workingDirectory: async () => HOMES[which],
    launchConversation: () => undefined,
    isAlive: async ({ name }) => agentOf(name).alive,
    resume: async (name) => {
      agentOf(name).alive = true;
      conversations.markConversationActive(name);
      return { status: 200, body: null };
    },
    message: async (name, text, steer) => {
      if (isAsking) return { status: 409, body: { deliveryUnknown: false } };
      log.push(steer ? 'steered' : 'typed');
      typed(name, text);
      return { status: 200, body: null };
    },
    stopConversation,
    hasTranscript: async () => true,
    evidence: async ({ name }, mark) => (agentOf(name).rows.some(({ text }) => text.includes(mark)) ? 'delivered' : 'absent'),
    limitedUntil: async () => null,
    readers: {
      activity: async (name) => ({ kind: 'read', isWorking: !agentOf(name).turnEnded, turnEnded: agentOf(name).turnEnded, lastMessageId: String(agentOf(name).rows.length) }),
      recentMessages: async (name) => agentOf(name).rows,
    },
    canRun: () => true,
    isDraining: () => false,
    toHost: toLaptop,
  });
  const chats = bindingManagedBotChats(admission, { ...defaultManagedBotChatsDeps(resume.wake), now: () => now, selfId: async () => IDS[which], stopConversation });
  return { chats, resume, host: hostManagedBotChats(resume, { now: () => now, self: async () => ({ environmentId: IDS[which], label: which }), pause: async () => undefined }) };
};
let desk: ReturnType<typeof computer>;
let laptop: ReturnType<typeof computer>;

const open = async (who: DashboardCredential, body: Record<string, unknown> = { kind: 'home' }): Promise<string> => ((await desk.chats.open(who, OPS, body)).body as any).chat.id;
const send = async (who: DashboardCredential, chat: string, text: string, files: string[] = []): Promise<string> => ((await desk.chats.send(who, chat, { text, files, operationId: op() })).body as any).message.id;
const texts = async (who: DashboardCredential, chat: string): Promise<string[]> => ((await desk.chats.read(who, chat, new URLSearchParams())).body as any).messages.map((message: any) => `${message.from}: ${message.text}`);
const memory = storageManagedBotMemory(admissionManagedBotAuthority({ now: () => now, selfId: async () => IDS.desk, jobOfSession: managedBotJobOfSession, messageOrigin: () => null }), { now: () => now, selfId: async () => IDS.desk });
const act = (who: DashboardCredential, chat: string, action: ManagedBotChatAction) => desk.resume.act(who, chat, action);
const statusOf = (id: string): string => {
  const { status, code } = getManagedBotChatMessage(id)!;
  return code === null ? status! : `${status} ${code}`;
};
/** Some time on both computers. A new session is launched as the start driver does it. */
async function settle(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    now += 31_000;
    await desk.resume.pass();
    await on('laptop', async () => {
      await laptop.resume.pass();
      for (const { name, awaitingStart } of conversations.listConversations()) {
        if (!awaitingStart) continue;
        const token = beginStartAttempt(name)!;
        typed(name, claimKeptMessages(name, token)[0]!.text);
        finishStart(name, token);
      }
    });
  }
}
/** The agent that works now says its last words. */
function says(text: string): string {
  const [name, agent] = [...agents].find(([, { turnEnded }]) => !turnEnded)!;
  agent.rows.push(row('assistant', text));
  agent.turnEnded = true;
  return name;
}
const heard = (words: string): number => [...agents.values()].flatMap(({ rows }) => rows).filter(({ role, text }) => role === 'user' && text.includes(words)).length;
const stopped = (): number => log.filter((line) => line.startsWith('stop mbot-')).length;

vi.mock('../../../../../lib/overdeck/managed-bot-authority-records.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../lib/overdeck/managed-bot-authority-records.js')>();
  return {
    ...actual,
    // The launch on the laptop, which puts the session behind its boundary.
    startManagedBotJob: (...args: Parameters<typeof actual.startManagedBotJob>) => {
      const access = actual.startManagedBotJob(...args);
      if (access.ok && !args[1].id.startsWith('@')) actual.confirmManagedBotBoundary(args[1]);
      return access;
    },
  };
});

beforeEach(() => {
  now = Date.parse('2026-12-31T12:00:00.000Z');
  link = 'online';
  isAsking = false;
  agents = new Map();
  log = [];
  closeOverdeckDatabase();
  for (const home of Object.values(HOMES)) for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(home, file), { force: true });
  insertManagedBot({
    id: OPS, ownerId: `operator:${IDS.desk}`, hostId: IDS.laptop, hostLabel: 'Laptop', hostIsLocal: false, handle: 'ops', name: 'Ops', purpose: 'Watch the releases', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck'], skills: ['release-notes'],
  }, { id: op(), fingerprint: 'ops' }, now);
  desk = computer('desk');
  laptop = computer('laptop');
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  for (const home of Object.values(HOMES)) rmSync(home, { recursive: true, force: true });
});

describe('inbox.ac2', () => {
  it('keeps a message pending while the computer is away, and delivers it once when it is back', async () => {
    link = 'offline';
    const home = await open(OWNER);
    const [kept, cancelled] = [await send(OWNER, home, 'Check the release'), await send(OWNER, home, 'Drop the tables')];
    await settle();
    expect(statusOf(kept)).toBe('waiting host-offline');
    expect((await act(OWNER, home, { action: 'cancel', message: cancelled })).status).toBe(200);
    // Overdeck starts again while the laptop is away.
    desk = computer('desk');
    link = 'online';
    await settle();
    expect(statusOf(kept)).toBe('running');
    says('It is ready');
    await settle();
    expect(await texts(OWNER, home)).toEqual(['person: Check the release', 'person: Drop the tables', 'bot: It is ready']);
    expect([heard('Check the release'), heard('Drop the tables')]).toEqual([1, 0]);
    expect(statusOf(cancelled)).toBe('cancelled');
  });

  it('delivers once when the answer of the link got lost, also after a restart of either side', async () => {
    const home = await open(OWNER);
    link = 'lost answer';
    const id = await send(OWNER, home, 'Check the release');
    await settle(1);
    expect(statusOf(id)).toBe('sending');
    desk = computer('desk');
    laptop = computer('laptop');
    link = 'online';
    await settle();
    expect(statusOf(id)).toBe('running');
    // It works on while the link is down.
    link = 'offline';
    await settle(1);
    expect(statusOf(id)).toBe('running host-offline');
    says('It is ready');
    await settle(1);
    link = 'online';
    await settle();
    expect(statusOf(id)).toBe('answered');
    expect(await texts(OWNER, home)).toEqual(['person: Check the release', 'bot: It is ready']);
    expect(heard('Check the release')).toBe(1);
  });

  it('never runs a message that was stopped before it arrived', async () => {
    const home = await open(OWNER);
    link = 'lost answer';
    const id = await send(OWNER, home, 'Check the release');
    const request = vi.fn();
    const turn = laptop.host.turn;
    // The request hangs on the way, and arrives after the stop.
    laptop.host.turn = async (credential, body) => { request(body); return turn(null, body); };
    now += 31_000;
    await desk.resume.pass();
    await act(OWNER, home, { action: 'interrupt', message: id });
    link = 'online';
    laptop.host.turn = turn;
    await settle(1);
    expect(log).toContain('POST stop');
    const late = await on('laptop', () => laptop.host.turn(machine(IDS.desk), request.mock.calls[0]![0]));
    expect(late.body).toMatchObject({ status: 'cancelled' });
    await settle();
    expect(heard('Check the release')).toBe(0);
    // The chat goes on.
    const next = await send(OWNER, home, 'And now?');
    await settle();
    expect(statusOf(next)).toBe('running');
  });
});

describe('a bot on a linked computer', () => {
  it('tells a new session there what everybody in the chat may read, and nothing before that', async () => {
    authority.insertManagedBotGrant({ id: 'mbg_ada', botId: OPS, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request', 'reply'], projects: null }, null, now);
    const side = await open(OWNER, { kind: 'side', thread: 'task-1' });
    await send(OWNER, side, 'The hint is blue');
    await settle();
    const first = says('Noted');
    await settle();
    expect((await desk.chats.invite(OWNER, side, { principal: { kind: 'member', id: 'org/ada' } })).status).toBe(200);
    await settle(1);
    expect(log).toContain(`stop ${first}`);
    await send(ADA, side, 'Hello from Ada');
    await settle();
    const second = says('Hello Ada');
    await settle();
    expect(second).not.toBe(first);
    expect(agentOf(second).rows[0]!.text).toContain('You are Ops');
    expect(agentOf(second).rows[0]!.text).not.toContain('blue');
    expect(await texts(ADA, side)).toEqual(['person: Hello from Ada', 'bot: Hello Ada']);

    // When the job here is over, another session starts there, and it knows what was said since.
    getOverdeckDatabase().prepare("UPDATE managed_bot_jobs SET status = 'stopped' WHERE status = 'running'").run();
    await send(ADA, side, 'Still there?');
    await settle();
    const third = says('Yes');
    expect(agentOf(third).rows[0]!.text).toMatch(/ada: Hello from Ada[\s\S]*You: Hello Ada[\s\S]*Still there\?/);
  });

  it('steers and stops the turn that runs there, and brings a file along', async () => {
    const home = await open(OWNER);
    const file = (await desk.chats.addFile(OWNER, home, { name: 'notes.txt', type: 'text/plain', contentBase64: Buffer.from('Heron').toString('base64') })).body as any;
    const first = await send(OWNER, home, 'Read this', [file.file.id]);
    const second = await send(OWNER, home, 'Quickly');
    await settle();
    expect([...agents.values()][0]!.rows[0]!.text).toMatch(new RegExp(`Read this\\n\\n@${HOMES.laptop}/conversation-attachments/mbot-[0-9a-f]+/[^\\n]*notes\\.txt$`));
    expect((await act(OWNER, home, { action: 'steer', message: second })).status).toBe(200);
    await settle(1);
    expect(log).toContain('steered');
    expect([statusOf(first), statusOf(second)]).toEqual(['running', 'running']);
    says('Both done');
    await settle();
    expect([statusOf(first), statusOf(second)]).toEqual(['answered', 'answered']);
    expect((await texts(OWNER, home)).filter((line) => line.startsWith('bot'))).toEqual(['bot: Both done']);

    const third = await send(OWNER, home, 'Go on');
    await settle();
    const before = stopped();
    // The laptop hears of the stop as soon as it is back.
    link = 'offline';
    await act(OWNER, home, { action: 'interrupt', message: third });
    await settle(1);
    expect([statusOf(third), stopped()]).toEqual(['cancelled interrupted', before]);
    link = 'online';
    await settle(1);
    expect(stopped()).toBe(before + 1);
  });

  it('brings both answers when the agent there did not take the second message into its turn', async () => {
    const home = await open(OWNER);
    const first = await send(OWNER, home, 'Question one');
    await settle();
    const second = await send(OWNER, home, 'Question two');
    isAsking = true;
    expect((await act(OWNER, home, { action: 'steer', message: second })).status).toBe(200);
    expect(log).not.toContain('steered');
    isAsking = false;
    says('ANSWER ONE');
    await settle(1);
    await settle();
    expect([statusOf(first), statusOf(second)]).toEqual(['answered', 'running']);
    says('ANSWER TWO');
    await settle();
    expect(statusOf(second)).toBe('answered');
    expect((await texts(OWNER, home)).filter((line) => line.startsWith('bot'))).toEqual(['bot: ANSWER ONE', 'bot: ANSWER TWO']);
  });

  it('brings both answers when both turns ended while the computer was away', async () => {
    const home = await open(OWNER);
    const first = await send(OWNER, home, 'Question one');
    await settle();
    const second = await send(OWNER, home, 'Question two');
    isAsking = true;
    await act(OWNER, home, { action: 'steer', message: second });
    isAsking = false;
    link = 'offline';
    says('ANSWER ONE');
    await settle();
    says('ANSWER TWO');
    await settle();
    link = 'online';
    await settle();
    expect([statusOf(first), statusOf(second)]).toEqual(['answered', 'answered']);
    expect((await texts(OWNER, home)).filter((line) => line.startsWith('bot'))).toEqual(['bot: ANSWER ONE', 'bot: ANSWER TWO']);
  });

  it('brings one answer for one turn, also when it ended between the questions about its two messages', async () => {
    const home = await open(OWNER);
    const first = await send(OWNER, home, 'Question one');
    await settle();
    const second = await send(OWNER, home, 'Question two');
    await act(OWNER, home, { action: 'steer', message: second });
    expect(log).toContain('steered');
    const { state } = laptop.host;
    let asked = 0;
    laptop.host.state = async (...args) => {
      const answer = await state(...args);
      // Right after the first message was reported as running.
      if (asked++ === 0) {
        says('Both');
        now += 31_000;
        await laptop.resume.pass();
      }
      return answer;
    };
    now += 31_000;
    await desk.resume.pass();
    expect([statusOf(first), statusOf(second)]).toEqual(['running', 'answered']);
    await settle();
    expect([statusOf(first), statusOf(second)]).toEqual(['answered', 'answered']);
    expect((await texts(OWNER, home)).filter((line) => line.startsWith('bot'))).toEqual(['bot: Both']);
  });

  it('gives no answer when the access was taken away during the turn, and stops the session there', async () => {
    authority.insertManagedBotGrant({ id: 'mbg_ada', botId: OPS, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request', 'reply'], projects: null }, null, now);
    const home = await open(ADA);
    const id = await send(ADA, home, 'Hello');
    await settle();
    authority.revokeManagedBotGrant('mbg_ada', now);
    const session = says('Too late');
    await settle();
    expect(statusOf(id)).toBe('failed job-stopped');
    expect(log).toContain(`stop ${session}`);
    expect(getOverdeckDatabase().prepare("SELECT COUNT(*) AS n FROM managed_bot_chat_messages WHERE sender = 'bot'").get()).toEqual({ n: 0 });
  });

  it('tells the session there what its bot may tell this person, keeps the notes here, and refreshes it between two turns (PAN-8189)', async () => {
    authority.insertManagedBotGrant({ id: 'mbg_ada', botId: OPS, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request', 'reply'], projects: null }, null, now);
    const add = async (who: DashboardCredential, body: object) => ((await memory.add(who, OPS, { ...body, operationId: op() })).body as any).note;
    const standing = await add(OWNER, { kind: 'instructions', text: 'Answer in French' });
    await add(OWNER, { kind: 'private', text: 'The board meets in Lisbon' });
    await add(ADA, { kind: 'private', text: 'I am on leave in March' });
    const home = await open(ADA);
    await send(ADA, home, 'Hello');
    await settle();
    const session = says('Bonjour');
    const launched = () => on('laptop', async () => readFileSync((await writeManagedBotLaunchContext({ kind: 'conversation', id: session }, now))!.file, 'utf8'));
    const text = await launched();
    expect(text).toMatch(/Watch the releases[\s\S]*Answer in French[\s\S]*> I am on leave in March/);
    expect(text).not.toContain('Lisbon');
    // Nobody finds a note on that computer.
    expect(await on('laptop', () => listManagedBotMemory(OPS))).toEqual([]);

    await settle();
    await memory.change(OWNER, standing.id, { action: 'edit', text: 'Answer in German', revision: 1, operationId: op() });
    await send(ADA, home, 'And now?');
    await settle();
    expect(stopped()).toBe(1);
    expect(await launched()).toContain('Answer in German');
    says('Guten Tag');
    await settle();
    expect(await texts(ADA, home)).toEqual(['person: Hello', 'bot: Bonjour', 'person: And now?', 'bot: Guten Tag']);
  });

  it('gives no work to a computer that would not tell the bot its instructions (PAN-8189)', async () => {
    const files = join(HOMES.desk, 'managed-bot-memory');
    await memory.add(OWNER, OPS, { kind: 'instructions', text: 'Never deploy', operationId: op() });
    link = 'no context';
    const home = await open(OWNER);
    const first = await send(OWNER, home, 'Hello');
    await settle();
    expect(statusOf(first)).toBe('failed host-too-old');
    link = 'online';
    rmSync(files, { recursive: true });
    const second = await send(OWNER, home, 'Hello again');
    await settle();
    expect(statusOf(second)).toBe('failed start-failed');
    expect(agents.size).toBe(0);
  });

  it('deletes what its session there read and said, after the stop, when the computer is back (PAN-8422)', async () => {
    const side = await open(OWNER, { kind: 'side', title: 'Question', operationId: op() });
    await send(OWNER, side, 'Where is the zebrafink?');
    await settle();
    says('The zebrafink is there.');
    await settle();
    await send(OWNER, side, 'Look at the zebrafink again');
    await settle();
    const words = (which: Computer) => on(which, () => ['managed_bot_chat_messages', 'managed_bot_jobs', 'managed_bot_notes', 'managed_bot_host_contexts'].filter((table) =>
      getOverdeckDatabase().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE text LIKE '%zebrafink%'`).get<{ n: number }>()!.n > 0));
    expect(await words('laptop')).toContain('managed_bot_chat_messages');

    const deletions = deletingManagedBotRooms(
      { inTurn: (_key, step) => step(), endChat: (chatId) => desk.resume.halt(chatId, true), deletionFrom: async () => ({ status: 403, body: {} }) },
      { now: () => now, self: async () => ({ id: IDS.desk }), links: async () => [{ environmentId: IDS.laptop, revokedAt: null }], toHost: toLaptop, pause: async () => undefined },
    );
    link = 'offline';
    await deleteManagedBotChat(side, { roomId: null, postId: null }, (chatId) => desk.resume.halt(chatId, true), { now: () => now, pause: async () => undefined });
    await deletions.pass();
    expect([await words('desk'), log.includes('POST delete')]).toEqual([[], false]);
    link = 'online';
    await settle(1);
    await deletions.pass();
    expect(log.indexOf('POST delete')).toBeGreaterThan(log.indexOf('POST stop'));
    expect([log.indexOf('POST stop') >= 0, await words('laptop')]).toEqual([true, []]);
    expect(getManagedBotChat(side)).toMatchObject({ title: null, conversation: null });
    await on('laptop', async () => {
      const thread = `mbj_${'0'.repeat(32)}`;
      expect((await laptop.host.remove(machine(IDS.desk), { thread })).status).toBe(200);
      for (const who of [OWNER, ADA, machine(IDS.desk, { agentId: 'agent-pan-1' })]) expect((await laptop.host.remove(who, { thread })).status).toBe(403);
    });
  });

  it('says when the computer runs a version without this door', async () => {
    link = 'old version';
    const home = await open(OWNER);
    const id = await send(OWNER, home, 'Hello');
    await settle(1);
    expect(statusOf(id)).toBe('failed host-too-old');
    expect(getManagedBotChat(home)!.jobId).toBeNull();
  });

  it('is no bot of the computer it works on, and that computer lets in only the operator of the one that keeps it', async () => {
    const home = await open(OWNER);
    await send(OWNER, home, 'Hello');
    let body: any;
    const turn = laptop.host.turn;
    laptop.host.turn = (credential, sent) => { body = sent; return turn(credential, sent); };
    await settle();
    await on('laptop', async () => {
      expect(listManagedBots()).toEqual([]);
      const [job] = getOverdeckDatabase().prepare('SELECT principal_kind, principal_id, mode FROM managed_bot_jobs').all();
      expect(job).toEqual({ principal_kind: 'machine', principal_id: IDS.desk, mode: 'brokered' });
      for (const credential of [OWNER, ADA, null, machine(IDS.desk, { agentId: 'agent-pan-1' })]) {
        expect((await turn(credential, body)).status).toBe(403);
        expect((await laptop.host.state(credential, body.message.id, 1)).status).toBe(403);
        expect((await laptop.host.stop(credential, { thread: body.thread, messages: [], over: true })).status).toBe(403);
      }
      const third = machine('33333333-3333-4333-8333-333333333333');
      // A third computer sees nothing of it, and cannot take over the bot by its id.
      expect((await laptop.host.state(third, body.message.id, 1)).body).toMatchObject({ code: 'unknown-turn' });
      expect((await turn(third, body)).body).toMatchObject({ code: 'bot-not-yours' });
      expect((await turn(machine(IDS.desk), { ...body, bot: { ...body.bot, owner: 'operator' } })).status).toBe(400);

      // The operator of this computer can pause it here.
      setManagedBotState(OPS, 1, 'pause', { id: op(), fingerprint: 'pause' }, now);
    });
    says('Hi');
    await settle();
    const next = await send(OWNER, home, 'Again');
    await settle();
    expect(statusOf(next)).not.toBe('running');
    expect(heard('Again')).toBe(0);
  });
});
