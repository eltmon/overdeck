/** PAN-8477: the owner lets one person in one connected chat place ask for work, and the yes ends with the connection. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MessageTarget, ToApproveAsker, ToApproveEntry } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../needs-you-state.js', () => ({ wakeNeedsYouWatch: vi.fn() }));
/** What a name means now, for a name that a handoff changed. */
const successors = vi.hoisted(() => new Map<string, string>());
vi.mock('../../../../lib/overdeck/conversation-successor.js', () => ({
  resolveTiedConversation: (name: string) => ({ kind: 'ok', conversation: { name: successors.get(name) ?? name } }),
}));

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import { PASSED_OWNER, passedByApproval } from '../../../../../tests/helpers/passed.js';
import { listForeignMessageAskers } from '../../../../lib/overdeck/foreign-message-records.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ApprovalGate, type GateDoor, type GateResult, makeApprovalGate } from '../approval-gate.js';
import { ChatFiles } from '../chat-files.js';
import { type ChatTie, ChatTies, ChatTieStore } from '../chat-ties.js';

const T0 = Date.parse('2027-01-02T12:00:00.000Z');
const OWNER: DashboardCredential = { kind: 'root-session' };
const MIA = { id: 'U2', name: 'Mia' };
const BEN = { id: 'U3', name: 'Ben' };
const ED = { id: 'U1', name: 'Ed' };
const TO_OTTER: MessageTarget = { issueId: null, conversation: 'otter', projectKey: null, projects: [] };

interface Payload { readonly account: string }

let db: OverdeckTestDb;
let dir: string;
let gate: ApprovalGate;
let ties: ChatTies;
let web: ChatTie;
let clock: number;
let count: number;
let lines: string[];

const connect = async (place = 'C1', { conversation = 'otter', replace = false, installationId = 'T1' } = {}): Promise<ChatTie> => {
  const made = await ties.connect({ provider: 'slack', installationId, place, placeLabel: `#${place}`, conversation }, replace);
  if (made.kind !== 'connected') throw new Error('not connected');
  return made.tie;
};

/** A message that waits. Gives the id of its entry. */
async function writes(person: { readonly id: string; readonly name: string | null } = MIA, { place = 'C1', target = TO_OTTER, account = 'T1' } = {}): Promise<string> {
  const event = `e${(count += 1)}`;
  const admission = await gate.admit({
    door: 'slack', eventKey: event, payload: { account } satisfies Payload, writer: person, owner: ED,
    // The label of the message can be older than the one of the tie.
    read: async () => ({ target, place: { key: place, label: '#old-name' }, threadKey: event, text: event }),
  });
  if (!('waits' in admission)) throw new Error('it did not wait');
  return admission.waits;
}

const askers = async (): Promise<readonly ToApproveAsker[]> => (await gate.feed()).askers!;
const entry = async (id: string): Promise<ToApproveEntry> => (await gate.feed()).entries.find((one) => one.id === id)!;
const change = async (body: Record<string, unknown>, credential: DashboardCredential | null = OWNER): Promise<GateResult> => gate.changePeople(credential, body);
const keyFor = ({ id }: ChatTie, person = MIA): string => `${id}|${person.id}`;
const allow = (tie: ChatTie, person = MIA): Promise<GateResult> => change({ asker: keyFor(tie, person), mayStartWork: true });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'approval-work-'));
  db = setupOverdeckTestDb();
  successors.clear();
  clock = T0;
  count = 0;
  lines = [];
  let ids = 0;
  const files = new ChatFiles({ root: () => join(dir, 'files') });
  ties = new ChatTies({ store: new ChatTieStore(() => join(dir, 'ties.json')), installs: { get: async () => null }, files, queued: () => undefined, now: () => clock, newId: () => `t${(ids += 1)}` });
  gate = makeApprovalGate({
    showFirst: () => false, saveShowFirst: async () => undefined, now: () => clock, newId: () => `m-${(ids += 1)}`, describeTarget: (target) => target as never,
    othersCanWrite: async () => true, files, people: { members: async () => null, isOutside: async () => false }, log: (line) => { lines.push(line); },
  });
  gate.register<Payload>({
    name: 'slack', account: ({ account }) => account, allowed: async () => true, current: async () => 'same', tell: async () => undefined,
    run: vi.fn<GateDoor<Payload>['run']>(async () => ({ ok: true })), postAnswer: async () => undefined,
  });
  gate.readTiedPlaces(ties);
  web = await connect();
});
afterEach(async () => {
  await gate.idle();
  teardownOverdeckTestDb(db);
  await rm(dir, { recursive: true, force: true });
});

describe('a person who may ask for work', () => {
  it('is nobody until the owner says so, and can be switched on, off and on again', async () => {
    const id = await writes();
    const asker = { key: keyFor(web), service: 'slack', personId: 'U2', personName: 'Mia', placeLabel: '#C1' };
    expect([gate.mayStartWork(web.id, 'U2'), await askers()]).toEqual([false, [{ ...asker, since: null }]]);
    expect((await entry(id)).work).toEqual({ key: asker.key, placeLabel: '#C1', on: false });

    const since = new Date(T0).toISOString();
    expect(await allow(web)).toMatchObject({ status: 200, body: { askers: [{ ...asker, since }], people: [] } });
    expect([gate.mayStartWork(web.id, 'U2'), (await entry(id)).work?.on]).toEqual([true, true]);
    clock += 1_000;
    await allow(web);
    expect(await askers()).toEqual([{ ...asker, since }]);

    for (let times = 0; times < 2; times += 1) {
      expect(await change({ asker: asker.key, mayStartWork: false })).toMatchObject({ status: 200, body: { askers: [{ since: null }] } });
      expect([gate.mayStartWork(web.id, 'U2'), (await entry(id)).work?.on]).toEqual([false, false]);
    }
    await allow(web);
    expect(gate.mayStartWork(web.id, 'U2')).toBe(true);
    expect(lines.filter((line) => line.includes(' work_')).map((line) => line.replace(/w-\d+/, 'w'))).toEqual(['[to-approve] w work_on', '[to-approve] w work_on', '[to-approve] w work_off', '[to-approve] w work_on']);
    expect(lines.join()).not.toMatch(/Mia|U2/);
  });

  it('may ask in this place only, and nobody else there may', async () => {
    const all = await connect('C2');
    await writes();
    await writes(BEN);
    await writes(MIA, { place: 'C2' });
    await allow(web);
    expect([gate.mayStartWork(web.id, 'U2'), gate.mayStartWork(web.id, 'U3'), gate.mayStartWork(all.id, 'U2')]).toEqual([true, false, false]);
    // Sorted by place, then by name.
    expect((await askers()).map(({ placeLabel, personName, since }) => [placeLabel, personName, since !== null])).toEqual([['#C1', 'Ben', false], ['#C1', 'Mia', true], ['#C2', 'Mia', false]]);
  });

  it.each([
    ['an unknown person', { asker: 't1|U9', mayStartWork: true }, 404],
    ['a part of a key', { asker: 't1', mayStartWork: true }, 404],
    ['another field', { asker: 't1|U2', mayStartWork: true, paused: true }, 400],
    ['no yes and no no', { asker: 't1|U2', mayStartWork: 'yes' }, 400],
    ['no key', { asker: 7, mayStartWork: true }, 400],
    ['only a yes', { mayStartWork: true }, 400],
  ])('is not switched on by %s', async (_what, body, status) => {
    await writes();
    expect((await change(body)).status).toBe(status);
    expect([listForeignMessageAskers(), (await gate.feed()).paused]).toEqual([[], false]);
  });

  it.each(['token', 'internal-token', 'machine', 'connector', 'member'])('is not switched on or off by %s', async (kind) => {
    await writes();
    await writes(BEN);
    await allow(web, BEN);
    const before = listForeignMessageAskers();
    for (const credential of [{ kind } as never, null]) {
      expect((await change({ asker: keyFor(web), mayStartWork: true }, credential)).status).toBe(403);
      expect((await change({ asker: keyFor(web, BEN), mayStartWork: false }, credential)).status).toBe(403);
    }
    expect(listForeignMessageAskers()).toEqual(before);
  });

  it('is known from a message that left no card, also when it was answered, and the owner never is', async () => {
    const said = (requester: string, name: string | null, eventId: string) => ({ thread: 't', eventId, requester, name, text: 'hi', files: 0 });
    const place = { provider: 'slack', installationId: 'T1', place: 'C1' } as const;
    await ties.enqueue(place, { ...said('U2', 'Mia', 'a'), passed: passedByApproval('m-x') });
    // Nobody knows the name of this one, so the store has the id.
    await ties.enqueue(place, { ...said('U4', null, 'b'), passed: passedByApproval('m-y') });
    await ties.enqueue(place, { ...said('U1', 'Ed', 'c'), passed: PASSED_OWNER });
    const both = [{ personId: 'U4', personName: null }, { personId: 'U2', personName: 'Mia' }];
    expect(await askers()).toMatchObject(both);
    expect(await askers()).toHaveLength(2);
    for (const { message } of await ties.messages()) {
      await ties.change(message, { state: 'sending', conversation: 'otter', sentAt: clock });
      await ties.remove(message.id);
    }
    expect(await ties.messages()).toEqual([]);
    expect(await askers()).toMatchObject([both[0]!, both[1]!]);
    expect((await allow(web)).status).toBe(200);
  });

  it.each<[string, Partial<MessageTarget>]>([
    ['an issue', { issueId: 'PAN-1', conversation: null }],
    ['another project', { conversation: null, projectKey: 'web' }],
    ['another conversation', { conversation: 'badger' }],
    ['a thread with work of its own', { projectKey: 'web' }],
    ['a bot', { bot: { id: 'b1', name: 'Scout' } }],
  ])('has no switch on a message to %s', async (_where, target) => {
    const id = await writes(MIA, { target: { ...TO_OTTER, ...target } });
    expect([(await entry(id)).work, await askers()]).toEqual([undefined, []]);
  });

  it('has no switch for a place that is not connected, or of another account', async () => {
    const ids = [await writes(MIA, { place: 'C9' }), await writes(MIA, { account: 'T2' })];
    for (const id of ids) expect(await entry(id)).not.toHaveProperty('work');
    expect(await askers()).toEqual([]);
  });

  it('keeps it when a handoff changes the conversation', async () => {
    const before = await writes();
    await allow(web);
    successors.set('otter', 'otter-2');
    const after = await writes(MIA, { target: { ...TO_OTTER, conversation: 'otter-2' } });
    for (const id of [before, after]) expect((await entry(id)).work).toMatchObject({ on: true });
    expect(gate.mayStartWork(web.id, 'U2')).toBe(true);
  });
});

describe('the yes ends', () => {
  beforeEach(async () => {
    await connect('C2');
    await writes();
    await writes(MIA, { place: 'C2' });
    for (const { key } of await askers()) await change({ asker: key, mayStartWork: true });
    expect(listForeignMessageAskers()).toHaveLength(2);
  });

  it('with its place, and another place keeps its own', async () => {
    gate.forgetPlace('slack', 'T1', 'C1');
    expect(listForeignMessageAskers()).toMatchObject([{ placeKey: 'C2' }]);
  });

  it('with the account, also when its messages stay', async () => {
    gate.forgetWork('slack', 'T2');
    expect(listForeignMessageAskers()).toHaveLength(2);
    gate.forgetWork('slack', 'T1');
    expect([listForeignMessageAskers(), (await gate.feed()).entries.length]).toEqual([[], 2]);
    await allow(web);
    gate.forgetAccount<Payload>('slack', 'T1', { account: ({ account }) => account, fileKey: () => 'none' });
    expect(listForeignMessageAskers()).toEqual([]);
  });

  it('when another conversation takes the place, also without a cleanup', async () => {
    const next = await connect('C1', { conversation: 'badger', replace: true });
    expect([next.id === web.id, gate.mayStartWork(next.id, 'U2')]).toEqual([false, false]);
    expect((await askers()).map(({ placeLabel }) => placeLabel)).toEqual(['#C2']);
    // The row that stayed can still be deleted.
    expect((await change({ asker: keyFor(web), mayStartWork: false })).status).toBe(200);
    expect(listForeignMessageAskers()).toHaveLength(1);
  });

  it('is not shown where no connected chats run, or while they cannot be read', async () => {
    gate.readTiedPlaces({ all: async () => { throw new Error('unreadable'); }, messages: async () => [] });
    const { entries, askers: none } = await gate.feed();
    expect([entries.length, entries.some(({ work }) => work !== undefined), none]).toEqual([2, false, []]);
  });

  describe('with a list of installed accounts', () => {
    const installed = (...workspaceIds: string[]) => workspaceIds.map((workspaceId) => ({ provider: 'slack', workspaceId }));

    it('when the account is gone from it, also after the same account is connected again', async () => {
      gate.connectedAccounts(installed('T1', 'T2'));
      expect(listForeignMessageAskers()).toHaveLength(2);

      gate.connectedAccounts(installed('T2'));
      const gone = await gate.feed();
      expect([listForeignMessageAskers(), gone.askers, gone.entries.some(({ work }) => work !== undefined)]).toEqual([[], [], false]);
      expect((await allow(web)).status).toBe(404);

      gate.connectedAccounts(installed('T1', 'T2'));
      expect(gate.mayStartWork(web.id, 'U2')).toBe(false);
      expect((await askers()).map(({ since }) => since)).toEqual([null, null]);
      expect(lines.filter((line) => line.includes(' work_gone'))).toHaveLength(2);
    });

    it('for the provider that lost the account only', () => {
      gate.connectedAccounts([{ provider: 'google-chat', workspaceId: 'T1' }]);
      expect(listForeignMessageAskers()).toEqual([]);
    });
  });
});
