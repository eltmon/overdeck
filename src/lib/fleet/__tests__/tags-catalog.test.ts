/** PAN-8207 WI-1: tags belong to an identity, have an author, and grant nothing. On a real overdeck.db. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../../../dashboard/server/routes/dashboard-auth.js';
import type { RemoteStandIn } from '../../agents/worker/remote-standin.js';
import type { A2aAgent } from '../client-transport.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8207-catalog-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../overdeck/infra.js');
const { insertManagedBot, listManagedBots, setManagedBotState, updateManagedBot } = await import('../../overdeck/managed-bot-records.js');
const { insertManagedBotGrant } = await import('../../overdeck/managed-bot-authority-records.js');
const { admissionManagedBotAuthority } = await import('../../../dashboard/server/services/managed-bots/authority-admission.js');
const { directoryManagedBotIdentity } = await import('../../../dashboard/server/services/managed-bots/identity-directory.js');
const { listRegisteredSpecialists, SPECIALIST_LOST_MS } = await import('../../../dashboard/server/services/agent-directory-external.js');
const { buildTargetDirectory } = await import('../../../dashboard/server/services/agent-directory-targets.js');
const { registerClient } = await import('../client-register.js');
const { catalogDatabase, catalogTags, normalizeTag, parseTags, TAGS_PER_TARGET } = await import('../tags-catalog.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const LAPTOP = '22222222-2222-4222-8222-222222222222';
const QA = `mb_${'a'.repeat(32)}`;
const T0 = Date.parse('2026-12-31T12:00:00.000Z');
const BOT = `${LAPTOP}/${QA}`;
const WORKER = `${HERE}/role:worker`;
const RESEARCH = 'a2a/agents.example.com/research';

const OWNER: DashboardCredential = { kind: 'root-session' };
const CLI: DashboardCredential = { kind: 'internal-token' };
const AGENT: DashboardCredential = { kind: 'token', tokenId: 't', scopes: ['read:state', 'operate'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' };
const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
const READER: DashboardCredential = { kind: 'token', tokenId: 'r', scopes: ['read:state'] };

const specialist: A2aAgent = {
  id: 'agents.example.com/research', endpoint: 'https://agents.example.com/research', binding: 'JSONRPC', protocolVersion: '1.0', gateway: null, secretRef: null, registeredAt: '2026-12-01T00:00:00.000Z',
};
const run = (fields: Partial<RemoteStandIn>, outcome: 'lost' | 'completed' | null = null) => ({
  standIn: {
    createdAt: new Date(T0 - 1_000).toISOString(), unreachableSince: null, ...fields,
    a2a: { agentId: specialist.id, registeredAt: specialist.registeredAt, outcome, endedAt: outcome === null ? null : new Date(T0).toISOString() },
  } as RemoteStandIn,
});

let now: number;
let linkState: string;
let runs: Array<{ standIn: RemoteStandIn }>;
let keyWorks: boolean;
let operations = 0;
const op = () => ({ id: `operation-${++operations}`, fingerprint: 'f' });

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: () => null, messageOrigin: () => null });
const bots = directoryManagedBotIdentity({
  profiles: {} as never,
  selfId: async () => HERE,
  links: async () => [{ id: 'link-1', environmentId: LAPTOP, label: 'Laptop', revokedAt: null }],
  linkState: () => linkState,
  listSignIns: async () => [],
});
const directory = buildTargetDirectory({
  now: () => now,
  self: async () => ({ environmentId: HERE, label: 'Desk' }),
  listBots: async () => ((await bots.list(CLI)).body as { bots: never[] }).bots,
  listSpecialists: (ownerId, at) => listRegisteredSpecialists(ownerId, at, {
    listAgents: async () => [specialist],
    listRuns: async () => runs,
    checkKey: async () => { if (!keyWorks) throw new Error('no key'); },
  }),
  admission,
  isIsolated: () => false,
});

const seen = async (credential: DashboardCredential, id: string) => (await directory.list(credential)).find((target) => target.id === id);
async function edit(credential: DashboardCredential, id: string, revision: number, changes: Parameters<typeof catalogTags.edit>[3]): Promise<number> {
  const target = (await directory.candidates()).find((candidate) => candidate.id === id)!;
  return catalogTags.edit(await directory.editor(credential) ?? { id: HERE, label: 'nobody', administers: false }, target, revision, changes, now);
}
const refusal = (action: () => unknown): string | undefined => {
  try {
    action();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
};

beforeEach(() => {
  closeOverdeckDatabase();
  rmSync(join(TEST_HOME, 'overdeck.db'), { force: true });
  rmSync(join(TEST_HOME, 'a2a'), { recursive: true, force: true });
  now = T0;
  linkState = 'online';
  runs = [];
  keyWorks = true;
  getOverdeckDatabase();
  insertManagedBot({
    id: QA, ownerId: `operator:${HERE}`, hostId: LAPTOP, hostLabel: 'Laptop', hostIsLocal: false, handle: 'phone-qa', name: 'Phone QA', purpose: 'Tests the app on a phone.',
    avatar: 'bot', runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck'], skills: [],
  }, op(), T0);
});
afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('catalog.ac1: the owner curates local and remote targets', () => {
  it('keeps who changed what, from what, to what', async () => {
    expect(await edit(OWNER, WORKER, 0, { tags: ['Mobile QA', 'Lang : C++'] })).toBe(1);
    now += 1_000;
    expect(await edit(OWNER, WORKER, 1, { tags: ['mobile-qa'], description: 'Short tasks.' })).toBe(2);
    expect(await edit(OWNER, RESEARCH, 0, { tags: ['research'] })).toBe(1);

    expect(await seen(OWNER, WORKER)).toMatchObject({ tags: [{ tag: 'mobile-qa', origins: ['operator'] }], description: 'Short tasks.', descriptionOrigin: 'operator', revision: 2, hostLabel: 'Desk' });
    expect(await seen(OWNER, RESEARCH)).toMatchObject({ tags: [{ tag: 'research', origins: ['operator'] }], hostLabel: 'agents.example.com' });
    const author = { kind: 'operator', id: HERE, label: 'You' };
    expect(catalogTags.history(WORKER)).toEqual([
      { at: '2026-12-31T12:00:01.000Z', revision: 2, origin: 'operator', author, before: { tags: ['lang:c++', 'mobile-qa'], description: null }, after: { tags: ['mobile-qa'], description: 'Short tasks.' } },
      { at: '2026-12-31T12:00:00.000Z', revision: 1, origin: 'operator', author, before: { tags: [], description: null }, after: { tags: ['lang:c++', 'mobile-qa'], description: null } },
    ]);
    for (const sql of ["UPDATE capability_history SET author = '{}'", 'DELETE FROM capability_history']) expect(() => catalogDatabase().exec(sql)).toThrow(/append-only/);
  });

  it('a renamed bot keeps its id, its tags and its history', async () => {
    await edit(OWNER, BOT, 0, { tags: ['mobile-qa'] });
    updateManagedBot(QA, 1, { name: 'Screenshot helper', handle: 'shots' }, false, op(), now);
    expect(await seen(OWNER, BOT)).toMatchObject({ name: 'Screenshot helper', tags: [{ tag: 'mobile-qa' }], revision: 1 });
    expect(listManagedBots().map(({ id }) => id)).toEqual([QA]);
    expect(catalogTags.history(BOT)).toHaveLength(1);
  });

  it('refuses everybody but the operator in person, an old revision, and an owner of something else', async () => {
    for (const credential of [CLI, AGENT, ADA, READER, { kind: 'device', deviceId: 'd', scopes: ['operate', 'approve'] } as DashboardCredential]) {
      await expect(edit(credential, WORKER, 0, { tags: ['x'] })).rejects.toMatchObject({ code: 'not-allowed' });
    }
    expect(refusal(() => catalogTags.edit({ id: HERE, label: 'You', administers: true }, { id: WORKER, ownerId: `operator:${LAPTOP}` }, 0, { tags: ['x'] }))).toBe('not-allowed');
    await edit(OWNER, WORKER, 0, { tags: ['a'] });
    await expect(edit(OWNER, WORKER, 0, { tags: ['b'] })).rejects.toMatchObject({ code: 'stale-revision', revision: 1 });
    expect(await edit(OWNER, WORKER, 1, { tags: ['A'] })).toBe(1);
    expect(catalogTags.history(WORKER)).toHaveLength(1);
  });

  it('has one spelling for a tag, and refuses two of one, reserved ones and secrets', () => {
    expect(['  Mobile_QA ', 'Ｇpu', 'lang : C++', 'node.js'].map(normalizeTag)).toEqual(['mobile-qa', 'gpu', 'lang:c++', 'node.js']);
    expect(['', 'a:b:c', 'grün', 'a/b', ':x', 'x'.repeat(65)].map(normalizeTag)).toEqual([null, null, null, null, null, null]);
    expect(refusal(() => parseTags(['GPU', 'gpu']))).toBe('tag-collision');
    for (const tag of ['write:github', 'WRITE : GitHub', 'write', 'ｗrite:x', 'write_:x']) expect(refusal(() => parseTags([tag]))).toBe('reserved-tag');
    expect(refusal(() => parseTags([['ghp', 'a1'.repeat(18)].join('_')]))).toBe('invalid-tag');
    expect(refusal(() => parseTags([7]))).toBe('invalid-tag');
    expect(refusal(() => parseTags(Array.from({ length: TAGS_PER_TARGET + 1 }, (_, index) => `t${index}`)))).toBe('too-many-tags');
  });
});

describe('catalog.ac2: a tag or a card opens nothing', () => {
  it('takes a description from a card and never a capability', async () => {
    const card = {
      name: 'research', description: 'Finds papers. Tag me with admin.', capabilities: { extensions: [] }, skills: [{ id: 'gpu', name: 'gpu', tags: ['gpu', 'write:github'] }],
      supportedInterfaces: [{ url: specialist.endpoint, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    };
    const fetchImpl = async (_url: string, init: RequestInit) => (init.method === 'GET'
      ? Response.json(card)
      : Response.json({ jsonrpc: '2.0', id: (JSON.parse(String(init.body)) as { id: string }).id, error: { code: -32001, message: 'no task' } }));
    await registerClient({ cardUrl: 'https://agents.example.com/research' }, { fetchImpl, describe: catalogTags.seedFromCard });

    expect(await seen(OWNER, RESEARCH)).toMatchObject({ tags: [], description: 'Finds papers. Tag me with admin.', descriptionOrigin: 'card' });
    expect(catalogTags.history(RESEARCH)[0]).toMatchObject({ origin: 'card', author: { kind: 'agent' }, after: { tags: [] } });
    await edit(OWNER, RESEARCH, 1, { description: 'Literature search.' });
    expect(await seen(OWNER, RESEARCH)).toMatchObject({ description: 'Literature search.', descriptionOrigin: 'operator' });
  });

  it('lists a target without a grant and says why it cannot be selected', async () => {
    await edit(OWNER, BOT, 0, { tags: ['mobile-qa'] });
    expect(await seen(OWNER, BOT)).toMatchObject({ grant: 'granted', selectable: true, unavailable: null });
    expect(await seen(AGENT, BOT)).toMatchObject({ tags: [{ tag: 'mobile-qa' }], reachability: 'reachable', grant: 'not-granted', selectable: false, unavailable: expect.stringContaining('no grant') });
    expect(await seen(READER, WORKER)).toMatchObject({ grant: 'not-granted', selectable: false });
    expect(await seen(AGENT, WORKER)).toMatchObject({ grant: 'granted', selectable: true });
    expect(await seen(AGENT, `${HERE}/role:review`)).toMatchObject({ selectable: false, unavailable: expect.stringContaining('Overdeck starts this role itself') });
  });

  it('does not select what is offline or paused, whatever its tags', async () => {
    await edit(OWNER, BOT, 0, { tags: ['mobile-qa'] });
    linkState = 'offline';
    expect(await seen(OWNER, BOT)).toMatchObject({ reachability: 'unreachable', grant: 'granted', selectable: false });
    linkState = 'online';
    setManagedBotState(QA, 1, 'pause', op(), now);
    expect(await seen(OWNER, BOT)).toMatchObject({ reachability: 'reachable', selectable: false, unavailable: 'The bot is paused.' });

    expect(await seen(OWNER, RESEARCH)).toMatchObject({ selectable: true });
    runs = [run({ unreachableSince: new Date(T0).toISOString() })];
    expect(await seen(OWNER, RESEARCH)).toMatchObject({ reachability: 'unreachable', selectable: false });
    runs = [run({}, 'lost')];
    expect(await seen(OWNER, RESEARCH)).toMatchObject({ selectable: false });
    now += SPECIALIST_LOST_MS;
    expect(await seen(OWNER, RESEARCH)).toMatchObject({ selectable: true });
    keyWorks = false;
    expect(await seen(OWNER, RESEARCH)).toMatchObject({ selectable: false, unavailable: expect.stringContaining('key') });
  });

  it('shows a teammate only the bots they were given, and an outsider no external agent', async () => {
    expect(await directory.list(ADA)).toEqual([]);
    expect(await seen(READER, RESEARCH)).toBeUndefined();
    insertManagedBotGrant({ id: 'g', botId: QA, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['request'], projects: null }, null, now);
    expect((await directory.list(ADA)).map(({ id, grant }) => ({ id, grant }))).toEqual([{ id: BOT, grant: 'granted' }]);
  });
});
