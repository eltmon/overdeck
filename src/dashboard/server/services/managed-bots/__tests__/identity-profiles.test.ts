/** PAN-8186 WI-1: managed bot profiles, on a real database. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { ManagedBotProfile } from '@overdeck/contracts';

import type { NewBotTask } from '../../../../../lib/overdeck/bot-task-records.js';
import type { SignInView } from '../../../../../lib/mcp/oauth-service.js';
import type { ManagedBotIdentityDeps, ManagedBotResult } from '../identity-profiles.js';

const T0 = Date.parse('2026-12-30T12:00:00.000Z');
const HERE = '11111111-1111-4111-8111-111111111111';
const LAPTOP = '22222222-2222-4222-8222-222222222222';
const CLIENT = 'odc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

let root: string;
let originalHome: string | undefined;
let now: number;
let links: Array<{ environmentId: string; label: string; revokedAt: string | null }>;
let defaultModel: string | undefined;
let operations = 0;

const op = () => `operation-${++operations}`;

async function closeDatabase() {
  (await import('../../../../../lib/overdeck/infra.js')).closeOverdeckDatabase();
}

beforeAll(async () => {
  await import('../identity-profiles.js');
  await import('../../bot-tasks.js');
}, 60_000);

beforeEach(async () => {
  originalHome = process.env.HOME;
  root = mkdtempSync(join(tmpdir(), 'pan-8186-'));
  process.env.HOME = root;
  process.env.OVERDECK_HOME = join(root, '.overdeck');
  mkdirSync(process.env.OVERDECK_HOME, { recursive: true });
  await closeDatabase();
  now = T0;
  links = [{ environmentId: LAPTOP, label: 'Laptop', revokedAt: null }];
  defaultModel = 'claude-sonnet-5-6';
});

afterEach(async () => {
  await closeDatabase();
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  delete process.env.OVERDECK_HOME;
  rmSync(root, { recursive: true, force: true });
});

async function profiles(overrides: Partial<ManagedBotIdentityDeps> = {}) {
  const { profilesManagedBotIdentity } = await import('../identity-profiles.js');
  return profilesManagedBotIdentity({
    now: () => now,
    self: async () => ({ environmentId: HERE, label: 'Desk' }),
    links: async () => links,
    localProjects: async () => ['overdeck', 'site'],
    linkedProjects: (id) => (id === LAPTOP ? ['notes'] : null),
    defaultModel: () => defaultModel,
    defaultHarness: () => 'claude-code',
    runtimeRefusal: async (harness, model) => (harness === 'codex' && model.startsWith('claude') ? 'Codex cannot run this model' : null),
    ...overrides,
  });
}

function bot(result: ManagedBotResult<{ bot: ManagedBotProfile }>): ManagedBotProfile {
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.bot;
}

async function records() {
  return import('../../../../../lib/overdeck/managed-bot-records.js');
}

async function tasks() {
  return import('../../../../../lib/overdeck/bot-task-records.js');
}

function task(botClientId: string, id: string): NewBotTask {
  return {
    id, botClientId, botName: 'Ops', senderKind: 'operator', senderId: null, senderLabel: 'the operator',
    text: 'Check the site', createdAtMs: T0, expiresAtMs: T0 + 3_600_000, deliveryState: 'none',
  };
}

describe('profiles.ac1: identity', () => {
  it('gives two bots with one name on two hosts their own ids', async () => {
    const service = await profiles();
    const here = bot(await service.create({ name: 'Ops' }, op()));
    const there = bot(await service.create({ name: 'Ops', hostId: LAPTOP }, op()));
    expect(here.id).not.toBe(there.id);
    expect(here).toMatchObject({ hostId: HERE, hostLabel: 'Desk', handle: 'ops', status: 'active', revision: 1, ownerId: `operator:${HERE}` });
    expect(there).toMatchObject({ hostId: LAPTOP, hostLabel: 'Laptop', handle: 'ops', ownerId: `operator:${HERE}` });
  });

  it('keeps the id, handle and grants of a renamed bot after the database is opened again', async () => {
    const service = await profiles();
    const before = bot(await service.create({ name: 'Ops', projects: ['site', 'overdeck'], skills: ['pan-status'] }, op()));
    now += 1_000;
    bot(await service.edit(before.id, before.revision, { name: 'Release desk' }, op()));
    await closeDatabase();
    const after = (await records()).getManagedBot(before.id);
    expect(after).toEqual({ ...before, name: 'Release desk', revision: 2, updatedAt: '2026-12-30T12:00:01.000Z' });
    expect(after?.projects).toEqual(['overdeck', 'site']);
  });

  it('stores the runtime resolved from the defaults, and keeps it when a default changes', async () => {
    const service = await profiles();
    const created = bot(await service.create({ name: 'Ops' }, op()));
    expect(created.runtime).toEqual({ harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' });
    defaultModel = 'claude-opus-5-6';
    expect(bot(await service.edit(created.id, 1, { effort: 'low' }, op())).runtime).toEqual({ ...created.runtime, effort: 'low' });
  });

  it('previews what a create would save and writes nothing', async () => {
    const service = await profiles();
    expect(await service.preview({ name: 'Écho Desk', hostId: LAPTOP, projects: ['notes'] })).toEqual({
      ok: true,
      preview: {
        host: { id: LAPTOP, label: 'Laptop', local: false }, handle: 'echo-desk',
        runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['notes'], skills: [],
      },
    });
    expect((await records()).listManagedBots()).toEqual([]);
  });

  it('keeps the grants of a local bot through a project key rename, and leaves a linked one alone', async () => {
    const service = await profiles({ linkedProjects: () => ['site'] });
    const here = bot(await service.create({ name: 'Ops', projects: ['site'] }, op()));
    const there = bot(await service.create({ name: 'Ops', hostId: LAPTOP, projects: ['site'] }, op()));
    await closeDatabase();
    const { dbRenameStep } = await import('../../../../../lib/overdeck/project-key-rename.js');
    const context = { overdeckHome: process.env.OVERDECK_HOME!, oldKey: 'site', newKey: 'www' };
    await dbRenameStep({ write: async () => undefined, restore: async () => undefined } as never).apply(context as never);
    const { getManagedBot } = await records();
    expect(getManagedBot(here.id)?.projects).toEqual(['www']);
    expect(getManagedBot(there.id)?.projects).toEqual(['site']);
  });
});

describe('profiles.ac2: conflicts', () => {
  it('refuses an edit made from an old revision and names the current one', async () => {
    const service = await profiles();
    const created = bot(await service.create({ name: 'Ops' }, op()));
    bot(await service.edit(created.id, 1, { purpose: 'Watch the site' }, op()));
    expect(await service.edit(created.id, 1, { purpose: 'Something else' }, op())).toMatchObject({ ok: false, code: 'stale-revision', revision: 2 });
    expect((await records()).getManagedBot(created.id)?.purpose).toBe('Watch the site');
  });

  it('refuses a handle that another bot on the host has, on create and on edit', async () => {
    const service = await profiles();
    bot(await service.create({ name: 'Ops' }, op()));
    const other = bot(await service.create({ name: 'Docs' }, op()));
    expect(await service.create({ name: 'OPS!' }, op())).toMatchObject({ ok: false, code: 'handle-taken', field: 'handle' });
    expect(await service.edit(other.id, 1, { handle: '@ops' }, op())).toMatchObject({ ok: false, code: 'handle-taken' });
  });

  it('refuses a host that is not linked, or whose link was revoked', async () => {
    const service = await profiles();
    const there = bot(await service.create({ name: 'Ops', hostId: LAPTOP }, op()));
    links = [{ environmentId: LAPTOP, label: 'Laptop', revokedAt: '2026-12-30T00:00:00.000Z' }];
    const refused = { ok: false, code: 'host-not-linked', field: 'hostId' };
    expect(await service.create({ name: 'Two', hostId: LAPTOP }, op())).toMatchObject(refused);
    expect(await service.edit(there.id, 1, { name: 'Three' }, op())).toMatchObject(refused);
    // Stopping a bot must always work; starting it again must not.
    const paused = bot(await service.setState(there.id, 1, 'pause', op()));
    expect(paused.status).toBe('paused');
    expect(await service.setState(there.id, 2, 'resume', op())).toMatchObject(refused);
  });

  it('refuses projects of a linked computer that has not told its projects', async () => {
    const service = await profiles({ linkedProjects: () => null });
    expect(await service.create({ name: 'Ops', hostId: LAPTOP, projects: ['notes'] }, op())).toMatchObject({ ok: false, code: 'host-projects-unknown', field: 'projects' });
  });
});

describe('profiles.ac2: archive', () => {
  it('ends dispatch, keeps the profile and its tasks, and does not touch a connected client', async () => {
    const service = await profiles();
    const { claimBotTask, getBotTask, insertBotTask, listBotTasks } = await tasks();
    const created = bot(await service.create({ name: 'Ops', projects: ['site'] }, op()));
    expect(insertBotTask(task(created.id, 'bt_0000000000000001'), [])).toBe('inserted');
    expect(insertBotTask(task(CLIENT, 'bt_0000000000000002'), [{ index: 0, name: 'a.txt', bytes: 1 }])).toBe('inserted');

    const archived = bot(await service.setState(created.id, 1, 'archive', op()));
    expect(archived).toMatchObject({ id: created.id, status: 'archived', projects: ['site'], archivedAt: '2026-12-30T12:00:00.000Z' });
    expect(insertBotTask(task(created.id, 'bt_0000000000000003'), [])).toBe('bot-unavailable');
    expect(listBotTasks({ botClientId: created.id, limit: 10 }).map((row) => row.id)).toEqual(['bt_0000000000000001']);

    expect(claimBotTask('bt_0000000000000002', CLIENT, T0)).toBe('claimed');
    expect(insertBotTask(task(CLIENT, 'bt_0000000000000004'), [])).toBe('inserted');
    expect(getBotTask('bt_0000000000000002')?.status).toBe('claimed');
  });

  it('holds the handle and refuses edits until the bot is restored, with its pause kept', async () => {
    const service = await profiles();
    const created = bot(await service.create({ name: 'Ops' }, op()));
    bot(await service.setState(created.id, 1, 'pause', op()));
    bot(await service.setState(created.id, 2, 'archive', op()));
    expect(await service.create({ name: 'Ops' }, op())).toMatchObject({ code: 'handle-taken', error: expect.stringContaining('archived bot') });
    expect(await service.edit(created.id, 3, { name: 'X' }, op())).toMatchObject({ code: 'bot-archived' });
    expect(await service.setState(created.id, 3, 'resume', op())).toMatchObject({ code: 'bot-archived' });
    expect(bot(await service.setState(created.id, 3, 'restore', op())).status).toBe('paused');
  });

  it('tells a task sender why a managed bot cannot take it, and still reaches a connected bot of that name', async () => {
    const service = await profiles();
    const created = bot(await service.create({ name: 'Ops' }, op()));
    const { createBotTaskService } = await import('../../bot-tasks.js');
    let signIns: SignInView[] = [];
    const sender = createBotTaskService({
      now: () => now, listSignIns: async () => signIns, publicBase: () => null, overdeckHome: () => process.env.OVERDECK_HOME!,
      emitActivity: () => undefined, getAgentState: () => null, getConversationByName: () => null, getConversationByAgentId: () => null,
      resolveFile: async () => { throw new Error('no files here'); }, machineLabel: async () => 'Desk', pendingInputKinds: async () => [],
      sendConversationMessage: async () => ({ status: 202, body: {} }), messageAgent: async () => ({ delivered: true, queuedToMail: false }),
    });
    const send = (to: string) => sender.send({ kind: 'internal-token' }, { bot: to, text: 'Check the site' });
    expect(await send('ops')).toMatchObject({ status: 409, body: { code: 'managed-bot-no-inbox' } });
    bot(await service.setState(created.id, 1, 'pause', op()));
    expect(await send(created.id)).toMatchObject({ status: 409, body: { code: 'bot-paused' } });
    bot(await service.setState(created.id, 2, 'archive', op()));
    expect(await send(`${HERE}/${created.id}`)).toMatchObject({ status: 409, body: { code: 'bot-archived' } });
    signIns = [{
      familyId: 'fam', clientId: CLIENT, clientName: 'Ops', level: 'message', scopes: ['tell'], createdAt: '2026-12-01T00:00:00.000Z',
      lastUsedAt: null, accessExpiresAt: null, refreshExpiresAt: '2027-01-01T00:00:00.000Z', headless: false, sharedAddress: false,
    }];
    expect(await send('ops')).toMatchObject({ status: 201, body: { task: { bot: { clientId: CLIENT } } } });
  });
});

describe('requests', () => {
  it('answers a retry with the saved bot, also when the host went away, and refuses a reused id', async () => {
    const service = await profiles();
    const create = op();
    const first = bot(await service.create({ name: 'Ops', hostId: LAPTOP }, create));
    links = [];
    expect(await service.create({ name: 'Ops', hostId: LAPTOP }, create)).toEqual({ ok: true, bot: first, replayed: true });
    expect(await service.create({ name: 'Other', hostId: LAPTOP }, create)).toMatchObject({ code: 'operation-reused' });
    const pause = op();
    bot(await service.setState(first.id, 1, 'pause', pause));
    expect(await service.setState(first.id, 1, 'pause', pause)).toMatchObject({ ok: true, replayed: true, bot: { revision: 2 } });
    expect((await records()).listManagedBots()).toHaveLength(1);
  });

  it('refuses a create without a model when none is configured', async () => {
    defaultModel = undefined;
    const service = await profiles();
    expect(await service.create({ name: 'Ops' }, op())).toMatchObject({ ok: false, code: 'no-default-model', field: 'model' });
    expect(bot(await service.create({ name: 'Ops', model: 'claude-opus-5-6' }, op())).runtime.model).toBe('claude-opus-5-6');
  });

  it.each([
    ['name', { name: '  ' }],
    ['handle', { name: 'Ops', handle: 'a b' }],
    ['handle', { name: '???' }],
    ['avatar', { name: 'Ops', avatar: 'https://example.com/a.png' }],
    ['harness', { name: 'Ops', harness: 'nothing' }],
    ['harness', { name: 'Ops', harness: 'codex' }],
    ['model', { name: 'Ops', model: 'rm -rf; x' }],
    ['effort', { name: 'Ops', effort: 'huge' }],
    ['projects', { name: 'Ops', projects: ['unknown'] }],
    ['skills', { name: 'Ops', skills: ['../x'] }],
  ])('names the field %s of an invalid choice', async (field, input) => {
    expect(await (await profiles()).create(input, op())).toMatchObject({ ok: false, code: 'invalid-field', field });
  });

  it('stores no credential and never repeats one in the error', async () => {
    const service = await profiles();
    const secret = ['ghp', 'a'.repeat(36)].join('_');
    const inPurpose = await service.create({ name: 'Ops', purpose: `Use ${secret}` }, op());
    const asField = await service.create({ name: 'Ops', token: secret }, op());
    const hyphenated = ['sk', 'ant', 'api03', 'a'.repeat(28)].join('-');
    const elsewhere = [
      await service.create({ name: 'Ops', skills: ['docs', secret] }, op()),
      await service.create({ name: 'Ops', handle: hyphenated }, op()),
      await service.create({ name: 'Ops', model: secret }, op()),
    ];
    expect(elsewhere).toMatchObject(['skills', 'handle', 'model'].map((field) => ({ code: 'invalid-field', field, error: expect.stringContaining('credential') })));
    expect(JSON.stringify(elsewhere)).not.toContain('a'.repeat(28));
    expect(inPurpose).toMatchObject({ code: 'invalid-field', field: 'purpose' });
    expect(asField).toMatchObject({ code: 'invalid-request' });
    expect(JSON.stringify([inPurpose, asField])).not.toContain(secret);
    expect((await records()).listManagedBots()).toEqual([]);
    // A plain name that a token rule also matches is a name.
    expect(await service.create({ name: 'Ops', skills: ['npm-dependency-update-helper'] }, op())).toMatchObject({ ok: true });
  });
});
