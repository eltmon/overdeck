/** PAN-8198 WI-2: bots that ask each other. Two computers with a database each; the link between them and what the agents say are fakes. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ManagedBotHandoffView, ManagedBotRuntime } from '@overdeck/contracts';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { ManagedBotHostRequest } from '../chats-away.js';
import type { ManagedBotHandoffs } from '../rooms-handoff.js';

const ROOT = mkdtempSync(join(tmpdir(), 'pan-8198-handoff-'));
const HOMES = { desk: join(ROOT, 'desk'), laptop: join(ROOT, 'laptop') };
const IDS = { desk: '11111111-1111-4111-8111-111111111111', laptop: '22222222-2222-4222-8222-222222222222' };
type Computer = keyof typeof HOMES;
vi.stubEnv('OVERDECK_HOME', HOMES.desk);
vi.stubEnv('HOME', ROOT);

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertCostEventsTx } = await import('../../../../../lib/overdeck/cost-batch.js');
const { bindManagedBotSpend, closeManagedBotSpend, openManagedBotSpend } = await import('../../../../../lib/overdeck/managed-bot-spend-records.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { confirmManagedBotBoundary, getManagedBotJob, insertManagedBotGrant, managedBotAuthorityDatabase, revokeManagedBotGrant } = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { addManagedBotNote } = await import('../../../../../lib/overdeck/managed-bot-effect-records.js');
const { answerManagedBotChatMessages, getManagedBotChat, getManagedBotChatMessage, listManagedBotChatMessages, moveManagedBotChatMessage } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { findManagedBotHandoffs, getManagedBotHandoff, listManagedBotHandoffEvents, managedBotSkillsInChat } = await import('../../../../../lib/overdeck/managed-bot-handoff-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { createConversation } = await import('../../../../../lib/overdeck/conversations.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { bindManagedBotChatJob, bindingManagedBotChats, defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { handoffManagedBotRooms } = await import('../rooms-handoff.js');

const T0 = Date.parse('2027-01-01T12:00:00.000Z');
const bot = (letter: string): string => `mb_${letter.repeat(32)}`;
const [OPS, DOCS, TESTS] = [bot('a'), bot('b'), bot('c')];
const ref = (computer: Computer, id: string): string => `${IDS[computer]}/${id}`;
const RUNTIME: ManagedBotRuntime = { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' };
const OWNER: DashboardCredential = { kind: 'root-session' };
const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
const machine = (from: Computer): DashboardCredential =>
  ({ kind: 'machine', tokenId: `t-${from}`, environmentId: IDS[from], scopes: ['tell', 'operate', 'read:state'], actor: 'operator', access: 'operator' }) as DashboardCredential;
const session = (name: string): DashboardCredential => ({ kind: 'token', tokenId: name, scopes: [], agentKind: 'conversation', agentId: name }) as DashboardCredential;

let now: number;
let operations = 0;
const op = (): string => `operation-${++operations}`;
/** `lost`: the other computer does it, and nobody hears so. `dropped`: it fails on the way, and nobody knows that. */
let link: 'online' | 'offline' | 'lost' | 'dropped' | 'old version' | 'other version';
/** Every request that left a computer, with its body. */
let wire: { path: string; body: string }[];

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

const linkFrom = (from: Computer): ManagedBotHostRequest => async (hostId, method, path, body) => {
  const to: Computer = hostId === IDS.desk ? 'desk' : 'laptop';
  if (link === 'offline') return 'away';
  // Through JSON, as on the wire.
  const sent = body === undefined ? undefined : JSON.parse(JSON.stringify(body)) as unknown;
  wire.push({ path: `${method} ${path}`, body: JSON.stringify(body ?? null) });
  if (link === 'old version') return { status: 404, json: { error: 'Not found' } };
  const isDelivery = method === 'POST' && path.endsWith('/bot-handoffs');
  if (link === 'dropped' && isDelivery) throw new Error('socket hang up');
  const [, , , , , id] = path.split('/');
  const door = computers[to].handoffs;
  const answer = await on(to, () => {
    if (path.endsWith('/check')) return door.check(machine(from), sent);
    if (method === 'GET') return door.state(machine(from), id!);
    return path.endsWith('/cancel') ? door.cancelled(machine(from), id!, sent) : door.receive(machine(from), sent);
  });
  if (link === 'lost' && isDelivery) throw new Error('socket hang up');
  const json = JSON.parse(JSON.stringify(answer.body)) as Record<string, unknown>;
  return { status: answer.status, json: link === 'other version' ? { ...json, version: 0 } : json };
};

const computer = (which: Computer) => {
  const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => IDS[which], jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
  const chatsDeps = { ...defaultManagedBotChatsDeps(() => undefined), now: () => now, selfId: async () => IDS[which], stopConversation: async () => undefined };
  const stopMessage = async (id: string) => (moveManagedBotChatMessage(id, ['waiting', 'sending', 'running', 'unknown'], 'cancelled', null) ? 'stopped' as const : 'too-late' as const);
  const handoffs: ManagedBotHandoffs = handoffManagedBotRooms(admission, { wake: () => undefined, stopMessage, halt: async () => undefined }, chatsDeps, {
    now: () => now, selfId: async () => IDS[which], links: async () => [{ environmentId: IDS[which === 'desk' ? 'laptop' : 'desk'], revokedAt: null }], toHost: linkFrom(which),
    isPriced: () => true, limits: { refusal: () => null },
  });
  return { chats: bindingManagedBotChats(admission, chatsDeps), handoffs };
};
const computers = { desk: computer('desk'), laptop: computer('laptop') };
const { desk } = computers;

const connect = (where: Computer, botId: string, peer: string, fields: Record<string, unknown> = {}) => on(where, () => computers[where].handoffs.setPeer(OWNER, botId, {
  peer, label: `Bot ${peer.at(-1)}`, send: true, receive: true, files: false, revision: 0, operationId: op(), ...fields,
}));
const grantLink = (where: Computer, botId: string, from: Computer) =>
  on(where, () => insertManagedBotGrant({ id: `mbg_${botId}`, botId, principal: { kind: 'machine', id: IDS[from], label: from }, rights: ['view', 'request', 'reply'], projects: null }, null, now));
const addBot = (where: Computer, id: string, skills: string[] = []) => on(where, () => insertManagedBot({
  id, ownerId: `operator:${IDS[where]}`, hostId: IDS[where], hostLabel: where, hostIsLocal: true, handle: `bot-${id.at(-1)}`, name: `Bot ${id.at(-1)}`, purpose: '', avatar: 'bot', runtime: RUNTIME, projects: ['overdeck'], skills,
}, { id: op(), fingerprint: id }, T0));

interface Asked { status: number; code: string | undefined; handoff: ManagedBotHandoffView }
async function ask(credential: DashboardCredential, body: Record<string, unknown>, from: Computer = 'desk'): Promise<Asked> {
  const answer = await on(from, () => computers[from].handoffs.ask(credential, { bot: OPS, to: ref('laptop', DOCS), text: 'Where is Heron?', operationId: op(), ...body }));
  const { handoff, code } = answer.body as { handoff: ManagedBotHandoffView; code?: string };
  return { status: answer.status, code, handoff };
}
const look = async (id: string): Promise<ManagedBotHandoffView> => ((await desk.handoffs.read(OWNER, id)).body as { handoff: ManagedBotHandoffView }).handoff;
/** Lets both computers look at everything that is due. */
async function later(ms = 120_000): Promise<void> {
  now += ms;
  await on('laptop', () => computers.laptop.handoffs.pass());
  await on('desk', () => desk.handoffs.pass());
}
/** The request as the computer of the other bot has it. */
const received = (where: Computer, id: string) => on(where, () => findManagedBotHandoffs(id).find(({ direction }) => direction === 'in'));
let sessions = 0;
/** The bot takes the message it waits with. Returns its session. */
function begin(chatId: string): string {
  const name = `bot-session-${++sessions}`;
  const message = listManagedBotChatMessages(chatId, 0, 100).find(({ status }) => status === 'waiting')!;
  expect(bindManagedBotChatJob(chatId, { messageId: message.id, request: message.text }, () => name, now).ok).toBe(true);
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: ROOT });
  confirmManagedBotBoundary({ kind: 'conversation', id: name });
  return name;
}
function answerNow(chatId: string, text: string): void {
  addManagedBotNote(getManagedBotChat(chatId)!.jobId!, 'reply', text, now);
  const open = listManagedBotChatMessages(chatId, 0, 100).filter(({ status }) => status === 'waiting' || status === 'sending' || status === 'running');
  answerManagedBotChatMessages(chatId, open, text);
}
/** A chat of this person with a bot, whose session has begun to work. */
async function working(credential: DashboardCredential, botId = OPS): Promise<{ chat: string; name: string }> {
  const chat = ((await desk.chats.open(credential, botId, { kind: 'side', project: 'overdeck', operationId: op() })).body as { chat: { id: string } }).chat.id;
  await desk.chats.send(credential, chat, { text: 'Find Heron', operationId: op() });
  return { chat, name: begin(chat) };
}

beforeEach(async () => {
  now = T0;
  link = 'online';
  wire = [];
  closeOverdeckDatabase();
  for (const home of Object.values(HOMES)) {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
  }
  await addBot('desk', OPS);
  await addBot('desk', TESTS);
  await addBot('laptop', DOCS, ['search', 'write']);
  await connect('desk', OPS, ref('laptop', DOCS));
  await connect('laptop', DOCS, ref('desk', OPS));
  await grantLink('laptop', DOCS, 'desk');
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('handoff.ac1', () => {
  it('a question goes over the link once and its answer comes back after the link was down', async () => {
    const { chat, name } = await working(OWNER);
    link = 'lost';
    const { status, handoff } = await ask(session(name), {});
    expect([status, handoff.status, handoff.code]).toEqual([202, 'unknown', 'no-answer-yet']);
    link = 'offline';
    await later();
    expect((await look(handoff.id)).status).toBe('unknown');

    const there = (await received('laptop', handoff.id))!;
    expect(there).toMatchObject({ correlationId: handoff.correlationId, from: ref('desk', OPS), origin: { hostId: IDS.desk, botId: OPS, label: 'The operator' } });
    await on('laptop', () => {
      begin(there.chatId!);
      answerNow(there.chatId!, 'Heron is in the docs.');
    });

    link = 'online';
    await later();
    expect(await look(handoff.id)).toMatchObject({ status: 'answered', reply: 'Heron is in the docs.', correlationId: handoff.correlationId, origin: handoff.origin });
    // It went out once, ran once, and the bot that asked hears it in the chat it asked from.
    expect(wire.filter(({ path }) => path === 'POST /api/machines/work/bot-handoffs')).toHaveLength(1);
    expect(await on('laptop', () => listManagedBotChatMessages(there.chatId!, 0, 100).filter(({ from }) => from === 'person'))).toHaveLength(1);
    const told = listManagedBotChatMessages(chat, 0, 100).at(-1)!;
    expect([told.author, told.status, told.text.includes('> Heron is in the docs.')]).toEqual([null, 'waiting', true]);
    expect(listManagedBotHandoffEvents({ id: handoff.id, direction: 'out' }).map(({ event }) => event)).toEqual(['sending', 'unknown', 'answered']);
    expect(await on('laptop', () => listManagedBotHandoffEvents({ id: handoff.id, direction: 'in' }).map(({ event }) => event))).toEqual(['acknowledged', 'answered']);
  });

  it('a request that never arrived goes out again at most three times with one id', async () => {
    link = 'dropped';
    const body = { operationId: op() };
    const { handoff } = await ask(OWNER, body);
    for (let round = 0; round < 6; round++) await later();
    expect(await look(handoff.id)).toMatchObject({ status: 'failed', code: 'not-delivered' });
    expect(wire.filter(({ path }) => path === 'POST /api/machines/work/bot-handoffs')).toHaveLength(3);
    // The same operation is the same request; with another text it is refused.
    const again = await ask(OWNER, body);
    expect([again.status, again.handoff.id]).toEqual([200, handoff.id]);
    expect((await ask(OWNER, { ...body, text: 'Something else' })).code).toBe('operation-reused');
  });

  it('waits for a computer that is off, and gives up after a day', async () => {
    link = 'offline';
    const first = await ask(OWNER, {});
    expect(first.handoff).toMatchObject({ status: 'sending', code: 'host-offline' });
    link = 'online';
    await later();
    expect((await look(first.handoff.id)).status).toBe('acknowledged');
    link = 'offline';
    const { handoff } = await ask(OWNER, {});
    await later(25 * 3_600_000);
    expect(await look(handoff.id)).toMatchObject({ status: 'failed', code: 'host-offline' });
  });

  it('a third bot answers through the second one, and the first asker stays the same', async () => {
    await connect('laptop', DOCS, ref('desk', TESTS));
    await connect('desk', TESTS, ref('laptop', DOCS));
    await grantLink('desk', TESTS, 'laptop');
    const { handoff } = await ask(OWNER, {});
    const second = (await received('laptop', handoff.id))!;
    const onward = await on('laptop', async () => {
      const name = begin(second.chatId!);
      const answer = await computers.laptop.handoffs.ask(session(name), { to: ref('desk', TESTS), text: 'Is Heron green?', operationId: op() });
      answerNow(second.chatId!, 'I asked another bot.');
      return (answer.body as { handoff: ManagedBotHandoffView }).handoff;
    });
    const third = (await received('desk', onward.id))!;
    expect(third).toMatchObject({ correlationId: handoff.correlationId, chain: [ref('desk', OPS), ref('laptop', DOCS)], origin: handoff.origin });
    await later();
    // What the second bot said meanwhile is not the answer.
    expect((await look(handoff.id)).status).toBe('running');
    begin(third.chatId!);
    answerNow(third.chatId!, 'Heron is green.');
    await later();
    expect(await on('laptop', () => listManagedBotChatMessages(second.chatId!, 0, 100).at(-1)!.text)).toContain('> Heron is green.');
    await on('laptop', () => answerNow(second.chatId!, 'Yes, Heron is green.'));
    await later();
    expect(await look(handoff.id)).toMatchObject({ status: 'answered', reply: 'Yes, Heron is green.', origin: handoff.origin });
  });
});

it('hands on what is left of the money of a request, and has no answer when nothing is left to read that of the other bot', async () => {
  await connect('desk', OPS, ref('laptop', DOCS), { maxUsd: 2, revision: 1 });
  await connect('laptop', DOCS, ref('desk', TESTS), { maxUsd: 5 });
  await connect('desk', TESTS, ref('laptop', DOCS));
  await grantLink('desk', TESTS, 'laptop');
  const { handoff } = await ask(OWNER, {});
  const second = (await received('laptop', handoff.id))!;
  const onward = (bot: string, text: string) => computers.laptop.handoffs.ask(session(bot), { to: ref('desk', TESTS), text, operationId: op() });
  const spent = (key: string, cost: number): void => {
    openManagedBotSpend({
      id: `mbs_${key}`, key, botId: DOCS, hostId: IDS.laptop, kind: 'chat', jobId: null, requester: second.actor, installation: '', source: 'dashboard', model: RUNTIME.model, unattended: false, chatId: second.chatId, subject: key, attempt: 1,
      estimateUsd: null, reservedUsd: 0,
    }, now);
    bindManagedBotSpend(`mbs_${key}`, { agentId: `agent-${key}`, jobId: null });
    insertCostEventsTx(getOverdeckDatabase(), [{
      ts: new Date(now), issueId: null, agentId: `agent-${key}`, sessionId: null, sessionType: null, provider: 'anthropic', model: RUNTIME.model, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost, requestId: key, sourceFile: null, costBasis: null,
    }], { maxRows: 1, budgetMs: 1_000, now: () => 0 });
    closeManagedBotSpend(`mbs_${key}`, { unused: false }, now);
  };
  const first = await on('laptop', async () => {
    const name = begin(second.chatId!);
    spent('one', 1.5);
    const { body } = await onward(name, 'Is Heron green?');
    spent('two', 0.5);
    expect(await onward(name, 'And Egret?')).toMatchObject({ status: 409, body: { code: 'budget-reached' } });
    answerNow(second.chatId!, 'I asked another bot.');
    return (body as { handoff: ManagedBotHandoffView }).handoff;
  });
  const third = (await received('desk', first.id))!;
  expect(third.maxUsd).toBe(0.5);
  begin(third.chatId!);
  answerNow(third.chatId!, 'Heron is green.');
  await later();
  await on('laptop', () => { moveManagedBotChatMessage(listManagedBotChatMessages(second.chatId!, 0, 100).at(-1)!.id, ['waiting'], 'failed', 'budget-stopped'); });
  await later();
  expect(await look(handoff.id)).toMatchObject({ status: 'failed', code: 'budget-stopped', reply: null });
});

describe('handoff.ac2', () => {
  const nothingLeft = (): void => {
    expect(wire.every(({ path }) => !path.endsWith('/bot-handoffs'))).toBe(true);
    expect(JSON.stringify(wire)).not.toContain('Heron');
  };

  it('a circle is refused at both ends, and at the other end also when the way is not told', async () => {
    const { handoff } = await ask(OWNER, {});
    const second = (await received('laptop', handoff.id))!;
    wire = [];
    await on('laptop', async () => {
      const name = begin(second.chatId!);
      const back = await computers.laptop.handoffs.ask(session(name), { to: ref('desk', OPS), text: 'Heron?', operationId: op() });
      expect(back).toMatchObject({ status: 409, body: { code: 'cycle' } });
    });
    nothingLeft();
    await connect('desk', OPS, ref('laptop', DOCS), { revision: 1 });
    await grantLink('desk', OPS, 'laptop');
    const offer = { version: 1, id: `mbh_${'1'.repeat(32)}`, correlationId: handoff.correlationId, kind: 'question', from: ref('laptop', DOCS), to: ref('desk', OPS), chain: [ref('laptop', DOCS)], projectKey: null, skills: null, maxUsd: null, files: 0 };
    expect((await desk.handoffs.check(machine('laptop'), offer)).body).toMatchObject({ code: 'cycle' });
    // A fifth step, and a way that is not one.
    const way = [...'def0'].map((letter) => ref('laptop', bot(letter)));
    const other = { ...offer, correlationId: offer.id };
    expect((await desk.handoffs.check(machine('laptop'), { ...other, chain: [...way, ref('laptop', DOCS)] })).body).toMatchObject({ code: 'too-many-hops' });
    expect((await desk.handoffs.check(machine('laptop'), { ...other, chain: [way[0], way[0], ref('laptop', DOCS)] })).status).toBe(409);
    expect((await desk.handoffs.check(machine('laptop'), { ...other, chain: [...way.slice(1), ref('laptop', DOCS)] })).status).toBe(200);
  });

  it('an older or another version of Overdeck gets no word of the request', async () => {
    for (const version of ['old version', 'other version'] as const) {
      link = version;
      const { handoff } = await ask(OWNER, {});
      expect(handoff).toMatchObject({ status: 'refused', code: 'host-too-old' });
      nothingLeft();
    }
  });

  it('a file needs its own yes on both computers', async () => {
    const { chat } = await working(OWNER);
    const { file } = (await desk.chats.addFile(OWNER, chat, { name: 'heron.txt', type: 'text/plain', contentBase64: Buffer.from('Heron').toString('base64') })).body as { file: { id: string } };
    await desk.chats.send(OWNER, chat, { text: 'Look', files: [file.id], operationId: op() });
    wire = [];
    expect((await ask(OWNER, { files: [file.id] })).code).toBe('files-not-approved');
    await connect('desk', OPS, ref('laptop', DOCS), { files: true, revision: 1 });
    expect((await ask(OWNER, { files: [file.id] })).handoff).toMatchObject({ status: 'refused', code: 'files-not-approved' });
    nothingLeft();
    expect(JSON.stringify(wire)).not.toContain('SGVyb24');
    expect((await ask(OWNER, { files: [`mbf_${'0'.repeat(32)}`] })).code).toBe('unknown-file');

    await connect('laptop', DOCS, ref('desk', OPS), { files: true, revision: 1 });
    const { handoff } = await ask(OWNER, { files: [file.id] });
    const there = (await received('laptop', handoff.id))!;
    expect(await on('laptop', () => getManagedBotChatMessage(there.messageId!)!.files.map(({ name }) => name))).toEqual(['heron.txt']);
  });

  it('takes the smaller of every limit, and refuses what one side does not allow', async () => {
    await connect('desk', OPS, ref('laptop', DOCS), { skills: ['search', 'deploy'], maxUsd: 2, revision: 1 });
    await connect('laptop', DOCS, ref('desk', OPS), { skills: ['search', 'write'], maxUsd: 5, projects: [], revision: 1 });
    const { handoff } = await ask(OWNER, {});
    const there = (await received('laptop', handoff.id))!;
    expect(there).toMatchObject({ skills: ['search'], maxUsd: 2 });
    expect(await on('laptop', () => managedBotSkillsInChat(['search', 'write'], there.chatId))).toEqual(['search']);
    expect((await ask(OWNER, { project: 'overdeck' })).handoff).toMatchObject({ status: 'refused', code: 'project-not-allowed' });
    expect((await ask(OWNER, { project: 'other' })).code).toBe('project-not-allowed');
  });

  it('refuses a bot that is not connected, a person without access, and a text with a credential', async () => {
    expect((await ask(OWNER, { bot: TESTS })).code).toBe('not-connected');
    expect((await ask(OWNER, { to: ref('laptop', TESTS) })).code).toBe('not-connected');
    expect((await ask(ADA, {})).status).toBe(403);
    const token = ['ghp', 'a'.repeat(36)].join('_');
    expect((await ask(OWNER, { text: `Use ${token}` })).code).toBe('holds-a-secret');
    await connect('laptop', DOCS, ref('desk', OPS), { receive: false, revision: 1 });
    expect((await ask(OWNER, {})).handoff).toMatchObject({ status: 'refused', code: 'not-connected' });
    nothingLeft();
    // Only the operator in person connects two bots, and only a linked operator comes in through the door for computers.
    for (const who of [ADA, { kind: 'internal-token' } as DashboardCredential]) expect((await desk.handoffs.setPeer(who, OPS, {})).status).toBe(403);
    for (const who of [OWNER, ADA, { ...machine('laptop'), actor: { agentId: 'a' } } as DashboardCredential]) expect((await desk.handoffs.receive(who, {})).status).toBe(403);
  });

  it('an answer with a credential stays where it is', async () => {
    const { handoff } = await ask(OWNER, {});
    const there = (await received('laptop', handoff.id))!;
    const token = ['ghp', 'b'.repeat(36)].join('_');
    await on('laptop', () => {
      begin(there.chatId!);
      answerNow(there.chatId!, `It is ${token}`);
    });
    await later();
    expect(await look(handoff.id)).toMatchObject({ status: 'failed', code: 'holds-a-secret', reply: null });
    expect(JSON.stringify(managedBotAuthorityDatabase().prepare('SELECT * FROM managed_bot_handoffs').all())).not.toContain(token);
  });

  it('a grant that ended stops the work there and keeps its answer back', async () => {
    const { handoff } = await ask(OWNER, {});
    const there = (await received('laptop', handoff.id))!;
    await on('laptop', () => {
      begin(there.chatId!);
      answerNow(there.chatId!, 'Heron is in the docs.');
      revokeManagedBotGrant(`mbg_${DOCS}`, now);
    });
    await later();
    expect(await look(handoff.id)).toMatchObject({ status: 'refused', code: 'access-ended', reply: null });
  });

  it('a person who lost their access does not get an answer, and the work is called off', async () => {
    insertManagedBotGrant({ id: 'mbg_ada', botId: OPS, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request', 'reply'], projects: null }, null, now);
    const { handoff } = await ask(ADA, {});
    expect(handoff.origin.label).toBe('ada');
    revokeManagedBotGrant('mbg_ada', now);
    await later();
    expect(await look(handoff.id)).toMatchObject({ status: 'cancelled', cancel: 'confirmed' });
    expect((await desk.handoffs.read(ADA, handoff.id)).status).toBe(404);
  });
});

describe('stopping a request', () => {
  it('stays open until the other computer confirms it', async () => {
    const { handoff } = await ask(OWNER, {});
    link = 'offline';
    await desk.handoffs.cancel(OWNER, handoff.id);
    expect(await look(handoff.id)).toMatchObject({ status: 'unknown', cancel: 'asked', code: 'stop-not-confirmed' });
    link = 'online';
    await later();
    expect(await look(handoff.id)).toMatchObject({ status: 'cancelled', cancel: 'confirmed' });
    expect((await received('laptop', handoff.id))!.status).toBe('cancelled');
  });

  it('a request that arrives after its stop never runs', async () => {
    link = 'dropped';
    const { handoff } = await ask(OWNER, {});
    link = 'online';
    await desk.handoffs.cancel(OWNER, handoff.id);
    expect((await look(handoff.id)).status).toBe('cancelled');
    const late = { version: 1, id: handoff.id, correlationId: handoff.correlationId, kind: 'question', from: handoff.from, to: handoff.to, chain: [handoff.from], projectKey: null, skills: null, maxUsd: null, files: 0, origin: handoff.origin, text: 'Where is Heron?', attachments: [] };
    expect((await on('laptop', () => computers.laptop.handoffs.receive(machine('desk'), late))).body).toMatchObject({ status: 'cancelled' });
    expect((await received('laptop', handoff.id))!.messageId).toBeNull();
  });
});

it('two bots of one computer ask each other under the same rules', async () => {
  await connect('desk', OPS, ref('desk', TESTS));
  expect((await ask(OWNER, { to: ref('desk', TESTS) })).handoff).toMatchObject({ status: 'refused', code: 'not-connected' });
  await connect('desk', TESTS, ref('desk', OPS));
  const { chat, name } = await working(OWNER);
  const { handoff } = await ask(session(name), { bot: undefined, to: ref('desk', TESTS) });
  const there = getManagedBotHandoff({ id: handoff.id, direction: 'in', peerHost: IDS.desk })!;
  const other = begin(there.chatId!);
  // The session of the other bot sees neither the request of the first one nor its chat.
  expect((await desk.handoffs.read(session(other), handoff.id)).status).toBe(404);
  expect(((await desk.handoffs.list(session(name), new URLSearchParams())).body as { peers: unknown[] }).peers).toHaveLength(2);
  answerNow(there.chatId!, 'Done.');
  await later();
  expect((await look(handoff.id)).reply).toBe('Done.');
  expect(listManagedBotChatMessages(chat, 0, 100).at(-1)!.text).toContain('> Done.');
  expect(wire).toEqual([]);
  expect(getManagedBotJob(getManagedBotChat(there.chatId!)!.jobId!)?.principal.kind).toBe('operator');
});
