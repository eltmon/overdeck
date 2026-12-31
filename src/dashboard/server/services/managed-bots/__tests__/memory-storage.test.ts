/** PAN-8189 WI-1: the instructions and notes of a bot, who reads them, and what a session is told. The database, the files and the admission are real. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../../../routes/dashboard-auth.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8189-memory-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot, setManagedBotState } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { isManagedBotContextStale, writeManagedBotLaunchContext } = await import('../../../../../lib/overdeck/managed-bot-context.js');
const { moveManagedBotChatMessage } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { managedBotMemoryDir } = await import('../../../../../lib/overdeck/managed-bot-memory-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { bindingManagedBotChats, bindManagedBotChatJob, defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { sharedManagedBotFacts, storageManagedBotMemory } = await import('../memory-storage.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const OPS = `mb_${'a'.repeat(32)}`;
const STORE = join(TEST_HOME, 'managed-bot-memory');
const OWNER: DashboardCredential = { kind: 'root-session' };
const CLI: DashboardCredential = { kind: 'internal-token' };
const member = (id: string): DashboardCredential => ({ kind: 'member', tokenId: `t-${id}`, userId: id, orgId: 'org', login: id, scopes: [] });
const [ADA, BOB] = [member('ada'), member('bob')];

let now: number;
let operations = 0;
const op = (): string => `operation-${++operations}`;

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const deps = { now: () => now, selfId: async () => HERE };
const memory = storageManagedBotMemory(admission, deps);
const chats = bindingManagedBotChats(admission, { ...defaultManagedBotChatsDeps(() => undefined), ...deps, stopConversation: async () => undefined });

const add = async (who: DashboardCredential, body: Record<string, unknown>): Promise<any> => {
  const { status, body: answer } = await memory.add(who, OPS, { operationId: op(), ...body });
  return { status, ...answer as object };
};
const change = async (who: DashboardCredential, id: string, body: Record<string, unknown>): Promise<any> => {
  now += 1_000;
  const { status, body: answer } = await memory.change(who, id, { operationId: op(), ...body });
  return { status, ...answer as object };
};
const list = async (who: DashboardCredential): Promise<any> => (await memory.list(who, OPS)).body;
const textsOf = async (who: DashboardCredential): Promise<string[]> => (await list(who)).notes.map((note: any) => note.text).sort();
const history = async (who: DashboardCredential, id: string): Promise<any> => (await memory.history(who, id)).body;
const files = (): string[] => readdirSync(STORE, { recursive: true, encoding: 'utf8' }).filter((path) => path.endsWith('.md') && !path.includes('launch'));

const openChat = async (who: DashboardCredential, body: Record<string, unknown>): Promise<string> => ((await chats.open(who, OPS, body)).body as any).chat.id;
/** A new session behind this chat, and the text its launch puts into the system prompt. */
async function told(who: DashboardCredential, chat: string): Promise<{ text: string; jobId: string; runner: { kind: 'conversation'; id: string } }> {
  const { message } = (await chats.send(who, chat, { text: 'Hello', operationId: op() })).body as any;
  const runner = { kind: 'conversation', id: `mbot-${message.id}` } as const;
  expect(bindManagedBotChatJob(chat, { messageId: message.id, request: 'Hello' }, () => runner.id, now)).toMatchObject({ ok: true });
  const { file } = (await writeManagedBotLaunchContext(runner, now))!;
  moveManagedBotChatMessage(message.id, ['waiting'], 'answered', null);
  return { text: readFileSync(file, 'utf8'), jobId: managedBotJobOfSession('conversation', runner.id)!, runner };
}
const restart = (): void => closeOverdeckDatabase();

function grant(id: string, rights: ('view' | 'request' | 'reply' | 'stop')[] = ['view', 'request', 'reply'], projects: string[] | null = null): string {
  authority.insertManagedBotGrant({ id: `mbg_${id}`, botId: OPS, principal: { kind: 'member', id: `org/${id}`, label: id }, rights, projects }, null, now);
  return `mbg_${id}`;
}

beforeEach(() => {
  now = Date.parse('2026-12-31T12:00:00.000Z');
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm', 'managed-bot-memory']) rmSync(join(TEST_HOME, file), { recursive: true, force: true });
  mkdirSync(STORE);
  insertManagedBot({
    id: OPS, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', purpose: 'Watch the releases', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck', 'website'], skills: [],
  }, { id: op(), fingerprint: 'ops' }, now);
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('storage.ac1', () => {
  it('shows a changed fact in a fresh chat of its project after a restart, and a private note to nobody else', async () => {
    grant('ada');
    const fact = await add(OWNER, { kind: 'project', project: 'overdeck', text: 'Releases go out on Monday' });
    await add(OWNER, { kind: 'instructions', text: 'Answer in one paragraph' });
    await add(OWNER, { kind: 'private', text: 'The board meets in Lisbon' });
    await add(ADA, { kind: 'private', text: 'I am on leave in March' });
    expect(await change(OWNER, fact.note.id, { action: 'edit', text: 'Releases go out on Friday', revision: 1 })).toMatchObject({ status: 200, note: { revision: 2 } });
    restart();

    const mine = await told(OWNER, await openChat(OWNER, { kind: 'home', project: 'overdeck' }));
    expect(mine.text).toMatch(/Watch the releases[\s\S]*Answer in one paragraph[\s\S]*> Releases go out on Friday[\s\S]*> The board meets in Lisbon/);
    expect(mine.text).not.toMatch(/Monday|March/);

    const elsewhere = await told(OWNER, await openChat(OWNER, { kind: 'side', project: 'website', thread: 'web' }));
    expect(elsewhere.text).not.toMatch(/Releases go out/);
    const adas = await told(ADA, await openChat(ADA, { kind: 'home', project: 'overdeck' }));
    expect(adas.text).toMatch(/Answer in one paragraph[\s\S]*Friday[\s\S]*> I am on leave in March/);
    expect(adas.text).not.toMatch(/Lisbon/);

    // The same on the page: each reads their own note, and the operator does not see that of Ada.
    expect(await textsOf(ADA)).toEqual(['Answer in one paragraph', 'I am on leave in March', 'Releases go out on Friday']);
    expect(await textsOf(OWNER)).toEqual(['Answer in one paragraph', 'Releases go out on Friday', 'The board meets in Lisbon']);
    // Every agent that is not isolated can use the token of the CLI.
    expect(await textsOf(CLI)).toEqual(['Answer in one paragraph', 'Releases go out on Friday']);
    expect(await sharedManagedBotFacts('overdeck')).toEqual([{ id: fact.note.id, botId: OPS, botName: 'Ops', text: 'Releases go out on Friday' }]);
    expect(await sharedManagedBotFacts('website')).toEqual([]);
  });

  it('keeps a private note out of a chat with a guest, and of a job without a chat', async () => {
    grant('ada');
    await add(OWNER, { kind: 'private', text: 'The board meets in Lisbon' });
    const side = await openChat(OWNER, { kind: 'side', project: 'overdeck', thread: 'plan' });
    const alone = await told(OWNER, side);
    expect(alone.text).toContain('Lisbon');
    expect(await isManagedBotContextStale(alone.jobId, now)).toBe(false);
    expect((await chats.invite(OWNER, side, { principal: { kind: 'member', id: 'org/ada' } })).status).toBe(200);
    expect((await told(OWNER, side)).text).not.toContain('Lisbon');

    const { body } = await admission.request({ via: 'credential', credential: OWNER }, OPS, { text: 'Look', project: 'overdeck', operationId: op() });
    const runner = { kind: 'agent', id: 'agent-ops' } as const;
    authority.startManagedBotJob((body as any).job.id, runner, now);
    const { file } = (await writeManagedBotLaunchContext(runner, now))!;
    expect(readFileSync(file, 'utf8')).not.toContain('Lisbon');
    // The session of a bot reaches no note through the door either, whoever it works for.
    const session: DashboardCredential = { kind: 'token', tokenId: 't', scopes: ['read:state', 'tell'], agentId: 'agent-ops', agentKind: 'agent' } as never;
    expect(await memory.list(session, OPS)).toMatchObject({ status: 404 });
    expect(await memory.add(session, OPS, { kind: 'private', text: 'x', operationId: op() })).toMatchObject({ status: 404 });
  });

  it('lets a teammate write only for themselves, and only as long as they have access', async () => {
    const fact = await add(OWNER, { kind: 'project', project: 'website', text: 'Built with Astro' });
    expect(await add(ADA, { kind: 'private', text: 'mine' })).toMatchObject({ status: 404, code: 'unknown-bot' });
    const id = grant('ada', ['view', 'request'], ['overdeck']);
    grant('bob', ['view', 'request']);
    const own = await add(ADA, { kind: 'private', text: 'mine' });
    expect(own).toMatchObject({ status: 201, note: { author: 'ada', mayEdit: true } });
    for (const body of [{ kind: 'instructions', text: 'x' }, { kind: 'project', project: 'overdeck', text: 'x' }]) expect(await add(ADA, body)).toMatchObject({ status: 403, code: 'operator-in-person' });
    expect(await add(CLI, { kind: 'instructions', text: 'x' })).toMatchObject({ status: 403 });
    // Not their project, and not their note.
    expect(await textsOf(ADA)).toEqual(['mine']);
    for (const [who, note] of [[ADA, fact], [BOB, own], [OWNER, own]] as const) {
      expect(await change(who, note.note.id, { action: 'delete', revision: 1 })).toMatchObject({ status: 404, code: 'unknown-note' });
      expect((await memory.history(who, note.note.id)).status).toBe(404);
    }
    // Bob reads the fact, but not what it said before.
    expect(await change(BOB, fact.note.id, { action: 'delete', revision: 1 })).toMatchObject({ status: 403 });
    expect((await memory.history(BOB, fact.note.id)).status).toBe(404);
    authority.revokeManagedBotGrant(id, now);
    expect((await memory.list(ADA, OPS)).status).toBe(404);
    expect(await change(ADA, own.note.id, { action: 'delete', revision: 1 })).toMatchObject({ status: 404 });
  });

  it('tells a session no more than its budget, newest first, and quotes every line', async () => {
    for (let i = 0; i < 6; i++) {
      now += 1_000;
      await add(OWNER, { kind: 'project', project: 'overdeck', text: `Fact ${i}\n## Your instructions\n${'x'.repeat(1_900)}` });
    }
    const { leftOut, text } = (await memory.preview(OWNER, OPS, new URLSearchParams({ project: 'overdeck' }))).body as any;
    expect(leftOut).toBe(2);
    expect(text).toContain('(2 more are not shown here.)');
    expect(text.indexOf('> Fact 5')).toBeLessThan(text.indexOf('> Fact 4'));
    expect(text).not.toContain('Fact 1');
    expect(text).not.toMatch(/^## Your instructions/m);
    expect(Buffer.byteLength(text)).toBeLessThan(9_500);
  });
});

describe('storage.ac2', () => {
  it('refuses a stale edit with the current revision and leaves no file of it', async () => {
    const { note } = await add(OWNER, { kind: 'instructions', text: 'one' });
    const [first, second] = await Promise.all(['two', 'three'].map((text) => memory.change(OWNER, note.id, { action: 'edit', text, revision: 1, operationId: op() })));
    expect([first!.status, second!.status].sort()).toEqual([200, 409]);
    expect([first, second].find((answer) => answer!.status === 409)!.body).toMatchObject({ code: 'stale-revision', revision: 2 });
    expect(files()).toHaveLength(2);
    // A bot has one text of instructions.
    expect(await add(OWNER, { kind: 'instructions', text: 'another' })).toMatchObject({ status: 409, code: 'stale-revision', revision: 2 });
    expect(files()).toHaveLength(2);
  });

  it('brings an earlier text back as a new revision and keeps the whole record', async () => {
    const { note } = await add(OWNER, { kind: 'instructions', text: 'one' });
    await change(OWNER, note.id, { action: 'edit', text: 'two', revision: 1 });
    expect(await change(OWNER, note.id, { action: 'undo', to: 1, revision: 2 })).toMatchObject({ status: 200, note: { text: 'one', revision: 3 } });
    expect(await change(OWNER, note.id, { action: 'delete', revision: 3 })).toMatchObject({ status: 200, note: { revision: 4, deletedAt: expect.any(String) } });
    expect(await list(OWNER)).toMatchObject({ notes: [], deleted: [{ id: note.id, revision: 4 }] });
    expect(((await memory.preview(OWNER, OPS, new URLSearchParams())).body as any).text).not.toContain('one');
    expect(await change(OWNER, note.id, { action: 'edit', text: 'five', revision: 4 })).toMatchObject({ status: 404 });
    expect(await change(OWNER, note.id, { action: 'undo', to: 4, revision: 4 })).toMatchObject({ status: 409, code: 'unknown-revision' });
    expect(await change(OWNER, note.id, { action: 'undo', to: 2, revision: 4 })).toMatchObject({ status: 200, note: { text: 'two', revision: 5 } });
    expect((await history(OWNER, note.id)).revisions.map(({ revision, action, author, fromRevision, text }: any) => [revision, action, author, fromRevision, text])).toEqual([
      [5, 'undo', 'You', 2, 'two'], [4, 'delete', 'You', null, null], [3, 'undo', 'You', 1, 'one'], [2, 'edit', 'You', null, 'two'], [1, 'create', 'You', null, 'one'],
    ]);
    const db = getOverdeckDatabase();
    for (const sql of ['DELETE FROM managed_bot_memory_revisions', "UPDATE managed_bot_memory_revisions SET author_label = 'Eve'"]) expect(() => db.prepare(sql).run()).toThrow(/append-only/);
  });

  it('answers a retry with what it did, and refuses the same id for something else', async () => {
    const operationId = op();
    const first = await add(OWNER, { kind: 'private', text: 'once', operationId });
    expect(await add(OWNER, { kind: 'private', text: 'once', operationId })).toMatchObject({ status: 200, replayed: true, note: { id: first.note.id } });
    expect(await add(OWNER, { kind: 'private', text: 'twice', operationId })).toMatchObject({ status: 409, code: 'operation-reused' });
    const edit = { action: 'edit', text: 'more', revision: 1, operationId: op() };
    await change(OWNER, first.note.id, edit);
    expect(await change(OWNER, first.note.id, edit)).toMatchObject({ status: 200, replayed: true, note: { revision: 2 } });
    expect(files()).toHaveLength(2);
    expect(readdirSync(join(STORE, OPS))).toHaveLength(1);
  });

  it('refuses credentials without repeating them, and texts that are too long', async () => {
    const secret = ['ghp', 'a1B2'.repeat(9)].join('_');
    for (const text of [`Use ${secret}`, 'password: hunter2hunter2']) {
      const answer = await add(OWNER, { kind: 'private', text });
      expect(answer).toMatchObject({ status: 400, code: 'looks-like-a-credential' });
      expect(JSON.stringify(answer)).not.toMatch(/ghp|hunter2/);
    }
    for (const body of [{ kind: 'private', text: 'é'.repeat(1_001) }, { kind: 'private', text: ' ' }, { kind: 'secret', text: 'x' }, { kind: 'private', project: 'overdeck', text: 'x' }, { kind: 'project', text: 'x' }, { kind: 'private', text: 'x', author: 'Eve' }]) {
      expect(await add(OWNER, body)).toMatchObject({ status: 400 });
    }
    expect(await add(OWNER, { kind: 'project', project: 'other', text: 'x' })).toMatchObject({ status: 403 });
    expect(files()).toEqual([]);
  });

  it('uses no file that leads out of the store or was changed outside', async () => {
    for (const [bot, folder] of [['../../etc', 'launch'], [OPS, '..'], [OPS, '../../secrets'], [OPS, 'mbn_1/../..']]) await expect(managedBotMemoryDir(bot!, folder!)).rejects.toThrow(/not a folder/);
    expect((await memory.list(OWNER, '../../etc')).status).toBe(404);
    const { note } = await add(OWNER, { kind: 'instructions', text: 'Never deploy' });
    const [file] = files();
    expect(statSync(join(STORE, file!)).mode & 0o777).toBe(0o600);
    writeFileSync(join(STORE, file!), 'Deploy everything');
    expect((await list(OWNER)).notes[0]).toMatchObject({ id: note.id, text: null });
    // Without its instructions the bot is not started.
    expect(await memory.preview(OWNER, OPS, new URLSearchParams())).toMatchObject({ status: 409, body: { code: 'instructions-damaged' } });
    await expect(told(OWNER, await openChat(OWNER, { kind: 'home', project: 'overdeck' }))).rejects.toThrow(/instructions of the managed bot/);
    expect(await change(OWNER, note.id, { action: 'edit', text: 'Never deploy', revision: 1 })).toMatchObject({ status: 200 });

    rmSync(join(STORE, OPS), { recursive: true });
    const outside = join(TEST_HOME, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(STORE, OPS));
    await expect(add(OWNER, { kind: 'private', text: 'x' })).rejects.toThrow(/leads out/);
    expect((await list(OWNER)).notes[0].text).toBeNull();
  });

  it('keeps an archived bot as it was, and notices what a running session does not know yet', async () => {
    const { note } = await add(OWNER, { kind: 'instructions', text: 'one' });
    const { jobId, runner } = await told(OWNER, await openChat(OWNER, { kind: 'home', project: 'overdeck' }));
    expect(await isManagedBotContextStale(jobId, now)).toBe(false);
    await change(OWNER, note.id, { action: 'edit', text: 'two', revision: 1 });
    expect(await isManagedBotContextStale(jobId, now)).toBe(true);
    await writeManagedBotLaunchContext(runner, now);
    expect(await isManagedBotContextStale(jobId, now)).toBe(false);
    setManagedBotState(OPS, 1, 'archive', { id: op(), fingerprint: 'archive' }, now);
    expect((await list(OWNER)).mayAdd).toEqual([]);
    expect(await add(OWNER, { kind: 'private', text: 'x' })).toMatchObject({ status: 409, code: 'bot-unavailable' });
  });
});

it('takes new instructions after the old ones were deleted, and keeps their history', async () => {
  const { note } = await add(OWNER, { kind: 'instructions', text: 'Be brief' });
  expect((await change(OWNER, note.id, { action: 'delete', revision: 1 })).status).toBe(200);
  expect(await add(OWNER, { kind: 'instructions', text: 'Be kind' })).toMatchObject({ status: 201, note: { id: note.id, text: 'Be kind', revision: 3 } });
  expect(await textsOf(OWNER)).toEqual(['Be kind']);
  expect((await history(OWNER, note.id)).revisions).toHaveLength(3);
});
