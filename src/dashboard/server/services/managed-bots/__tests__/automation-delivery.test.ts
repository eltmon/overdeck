/** PAN-8192 WI-3: the answer of a run on its way to a thread of a connected chat, and a run that is stopped or repeated. Slack, Google Chat and the agents are fakes; the records are real. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IntegrationInstallView } from '@overdeck/contracts';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { ManagedBotItemSources } from '../items-commitments.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8192-delivery-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const config = vi.hoisted(() => ({ delegation: true }));
vi.mock('../../../../../lib/config-yaml.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../../lib/config-yaml.js')>(),
  loadConfigNoMigration: async () => ({ config: { integrations: { slack: config, googleChat: config } } }),
}));

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot, setManagedBotState } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const chats = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const records = await import('../../../../../lib/overdeck/managed-bot-automation-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { emptyChatRecord } = await import('../../chat-threads.js');
const { GoogleChatPostError } = await import('../../google-chat-api.js');
const { googleChatRooms } = await import('../../google-chat-relay.js');
const { GoogleChatThreadStore, spaceRecordKey } = await import('../../google-chat-threads.js');
const { slackChatRooms } = await import('../../slack-thread-relay.js');
const { SlackThreadStore, slackRecordKey } = await import('../../slack-threads.js');
const { SlackApiError } = await import('../../slack-web-api.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } = await import('../authority-effects.js');
const { deliverManagedBotRuns, MANAGED_BOT_DELIVERY_TRIES, managedBotRunMark } = await import('../automation-delivery.js');
const { rulesManagedBotAutomation } = await import('../automation-rules.js');
const { runManagedBotAutomation } = await import('../automation-runs.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const OPS = `mb_${'a'.repeat(32)}`;
const OWNER: DashboardCredential = { kind: 'root-session' };
const member = (id: string): DashboardCredential => ({ kind: 'member', tokenId: `t-${id}`, userId: id, orgId: 'org', login: id, scopes: [] });
const DAY = 86_400_000;
const SLACK = { kind: 'room', door: 'slack', key: slackRecordKey('T1', 'C1', '1700000000.000100')! } as const;
const GOOGLE = { kind: 'room', door: 'google-chat', key: spaceRecordKey('100', 'AAAA', 'BBBB')! } as const;

let now: number;
let operations = 0;
const op = (): string => `operation-${++operations}`;
let installs: IntegrationInstallView[];
/** What stands in each thread, and what the next posts meet. */
let posted: { to: string; id: string | null; text: string }[];
let meets: ((arrive: () => void) => void)[];
let canRead: boolean;
let stopped: string[];

const post = (to: string, id: string | null, text: string): void => {
  const arrive = (): void => {
    // Google makes no second post with the same id.
    if (id === null || !posted.some((known) => known.id === id)) posted.push({ to, id, text });
  };
  const meet = meets.shift();
  if (meet) meet(arrive);
  else arrive();
};
const slackStore = new SlackThreadStore(() => join(TEST_HOME, 'slack.json'));
const googleStore = new GoogleChatThreadStore(() => join(TEST_HOME, 'google.json'));
const ports = {
  slack: slackChatRooms({
    now: () => now,
    store: slackStore,
    installs: { get: async (_provider, id) => installs.find(({ workspaceId }) => workspaceId === id) ?? null },
    api: {
      post: async (_team, message) => post(`${message.channel}/${message.threadTs}`, null, 'markdown' in message ? message.markdown : message.text),
      channelName: async () => 'dev',
      async hasPosted(_team, { words }) {
        if (!canRead) throw new SlackApiError('unavailable', 'no answer');
        return posted.some(({ text }) => text.includes(words));
      },
    },
  }),
  'google-chat': googleChatRooms({
    now: () => now,
    store: googleStore,
    installs: { get: async (_provider, id) => installs.find(({ workspaceId }) => workspaceId === id) ?? null },
    api: { isOnline: () => true, post: async (_install, { space, thread }, message) => post(`${space}/${thread}`, `${message.key} ${message.what}`, 'markdown' in message ? message.markdown : '') },
  }),
};
let isConnected: boolean;
const rooms = (door: 'slack' | 'google-chat') => (isConnected ? ports[door] : null);

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const effects = effectsManagedBotAuthority(admission, defaultManagedBotEffectsDeps(() => now));
const sources = { projectOfIssue: () => 'overdeck', repositoriesOf: async () => [], issueState: async () => 'working', pullRequest: () => null } satisfies Partial<ManagedBotItemSources>;
/** New ones each time, as after a restart. */
const runs = () => runManagedBotAutomation({ now: () => now, selfId: async () => HERE, sources, wakeChat: () => undefined, wakeDelivery: () => undefined, rooms });
const delivery = () => deliverManagedBotRuns({ now: () => now, rooms });
const rules = rulesManagedBotAutomation(admission, {
  now: () => now, selfId: async () => HERE, sources, usdPerRun: () => null, timeZone: () => 'UTC', wake: () => undefined, rooms,
  async stopMessage(id) {
    stopped.push(id);
    return chats.moveManagedBotChatMessage(id, ['waiting', 'sending', 'running'], 'cancelled', 'interrupted') ? 'stopped' : 'too-late';
  },
});

const save = (who: DashboardCredential, destination: unknown, fields: Record<string, unknown> = {}) =>
  rules.save(who, OPS, { name: 'Morning *report*', trigger: { kind: 'daily', time: '09:00' }, task: 'Write what changed.', project: 'overdeck', destination, operationId: op(), ...fields });
const change = (id: string, action: string, fields: Record<string, unknown> = {}, who = OWNER) =>
  rules.change(who, id, { action, version: records.getManagedBotRule(id)!.version, operationId: op(), ...fields });
async function live(destination: unknown = SLACK, fields: Record<string, unknown> = {}): Promise<string> {
  const { status, body } = await save(OWNER, destination, fields);
  expect(status, JSON.stringify(body)).toBe(201);
  const { rule, preview } = body as { rule: { id: string }; preview: { digest: string } };
  expect((await change(rule.id, 'enable', { digest: preview.digest })).status).toBe(200);
  return rule.id;
}
const runOf = (id: string) => records.listManagedBotRuleRuns(id, 1)[0]!;
const shown = async (id: string) => (await rules.read(OWNER, id)).body as { runs: { id: string; state: string; code: string | null; delivery: Record<string, unknown> | null }[] };
const messages = () => authority.managedBotAuthorityDatabase().prepare("SELECT id, text FROM managed_bot_chat_messages WHERE sender = 'person'").all<{ id: string; text: string }>();

/** The bot behind the chat of the run answers, as the chat driver writes it down. */
async function answer(id: string, text: string): Promise<void> {
  const { chatId, messageId } = runOf(id);
  const { body } = await admission.request({ via: 'credential', credential: OWNER }, OPS, { text: 'x', project: 'overdeck', operationId: op() });
  const jobId = (body as { job: { id: string } }).job.id;
  const session = { kind: 'conversation', id: `mbot-${jobId.slice(4)}` } as const;
  authority.startManagedBotJob(jobId, session, now);
  authority.confirmManagedBotBoundary(session);
  chats.bindManagedBotChat(chatId!, { conversation: session.id, jobId });
  expect(chats.claimManagedBotChatMessage(messageId!, { conversation: session.id, baseline: null }, now)).toBe(true);
  await effects.proposeFor(jobId, { action: 'reply', resource: 'thread', args: { text }, operationId: op() });
  chats.answerManagedBotChatMessages(chatId!, [chats.getManagedBotChatMessage(messageId!)!], text);
}
/** A rule whose run has just been answered. */
async function answered(destination: unknown = SLACK, text = 'Nothing changed.'): Promise<string> {
  const id = await live(destination);
  await change(id, 'run');
  await runs().pass();
  await answer(id, text);
  await runs().pass();
  expect(runOf(id)).toMatchObject({ state: 'finished', delivery: 'pending' });
  return id;
}

beforeEach(async () => {
  now = Date.parse('2027-03-11T15:00:00.000Z');
  [posted, meets, stopped, canRead, isConnected] = [[], [], [], true, true];
  config.delegation = true;
  closeOverdeckDatabase();
  for (const name of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, name), { force: true });
  insertManagedBot({
    id: OPS, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck'], skills: [],
  }, { id: op(), fingerprint: 'Ops' }, now);
  const install = { workspaceName: 'Acme', environmentId: 'e', status: 'active', installedAt: 1, installer: { id: 'U1', name: 'You' }, allowlist: [] } as const;
  installs = [{ ...install, provider: 'slack', workspaceId: 'T1' }, { ...install, provider: 'google-chat', workspaceId: '100' }];
  await slackStore.update(SLACK.key, () => ({ ...emptyChatRecord({ key: SLACK.key, installationId: 'T1', requester: 'U1' }, now), channel: 'C1', threadTs: '1700000000.000100' }), now);
  await googleStore.update(GOOGLE.key, () => ({ ...emptyChatRecord({ key: GOOGLE.key, installationId: '100', requester: 'U1' }, now), space: 'AAAA', direct: false, threads: ['BBBB'], askedAt: now }), now);
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('history.ac1', () => {
  it('returns the answer once after a restart, and gives the work to no agent again', async () => {
    const id = await live();
    await change(id, 'run');
    await runs().pass();
    // The server stops after the agent has it, and comes back while it works.
    closeOverdeckDatabase();
    await runs().pass();
    await delivery().pass();
    expect([messages().length, posted]).toEqual([1, []]);
    await answer(id, 'Two things changed.');
    closeOverdeckDatabase();
    await Promise.all([runs().pass(), runs().pass()]);
    await Promise.all([delivery().pass(), delivery().pass()]);
    closeOverdeckDatabase();
    await runs().pass();
    await delivery().pass();

    expect(messages()).toHaveLength(1);
    expect(posted).toHaveLength(1);
    const run = runOf(id);
    expect(posted[0]).toMatchObject({ to: 'C1/1700000000.000100', text: `**Morning report** (Ops, ${managedBotRunMark(run.id)})\n\nTwo things changed.` });
    expect(records.listManagedBotRuleReceipts(run.id).map(({ stage }) => stage)).toEqual(['due', 'claimed', 'admitted', 'finished', 'delivery-pending', 'delivery-sending', 'delivery-delivered']);
    expect((await shown(id)).runs).toMatchObject([{ state: 'finished', delivery: { state: 'delivered', to: '#dev in Slack', reason: null, nextAt: null } }]);
  });

  it('makes up for one time at most after a day offline, and keeps the others as one skipped line', async () => {
    const id = await live(SLACK, { trigger: { kind: 'interval', minutes: 240 } });
    now += DAY;
    await runs().pass();
    await runs().pass();
    const all = records.listManagedBotRuleRuns(id, 50);
    expect(all.map(({ state, code }) => [state, code])).toEqual([['admitted', null], ['skipped', 'missed']]);
    expect(all[1]!.reason).toContain('5 times');
    expect(messages()).toHaveLength(1);
  });

  it.each([['arrived', 1], ['did not arrive', 1]] as const)('looks a post without an answer up before it sends again: it %s', async (what, count) => {
    for (const room of [SLACK, GOOGLE]) {
      posted = [];
      const id = await answered(room);
      meets = [(arrive) => {
        if (what === 'arrived') arrive();
        throw room === SLACK ? new SlackApiError('unavailable', 'no answer') : new GoogleChatPostError('timeout');
      }];
      await delivery().pass();
      expect(runOf(id)).toMatchObject({ state: 'finished', delivery: 'unknown', deliveryCode: 'room-cannot-tell', deliveryTries: 1 });
      await delivery().pass();
      now += 31_000;
      await delivery().pass();
      expect([runOf(id).delivery, posted.length]).toEqual(['delivered', count]);
    }
  });

  it('treats what a stop of the server left on its way as unknown, and never as not sent', async () => {
    const id = await answered();
    records.moveManagedBotRuleDelivery(runOf(id).id, ['pending'], { state: 'sending' }, now);
    canRead = false;
    for (let tries = 0; tries < MANAGED_BOT_DELIVERY_TRIES + 2; tries++) {
      await delivery().pass();
      now += 31 * 60_000;
    }
    // Nobody could look, so it was not sent again.
    expect(posted).toEqual([]);
    expect((await shown(id)).runs).toMatchObject([{ state: 'finished', delivery: { state: 'unknown', nextAt: null } }]);
  });

  it('repeats what the chat did not take with a growing pause, and gives up in the end', async () => {
    const id = await answered();
    meets = Array.from({ length: 20 }, () => () => { throw new SlackApiError('rate_limited', 'slow down'); });
    const pauses: number[] = [];
    for (let tries = 1; tries < MANAGED_BOT_DELIVERY_TRIES; tries++) {
      await delivery().pass();
      const { delivery: state, deliveryNextMs } = runOf(id);
      expect(state).toBe('pending');
      pauses.push((deliveryNextMs! - now) / 1_000);
      now = deliveryNextMs! - 1;
      await delivery().pass();
      expect(runOf(id).deliveryTries).toBe(tries);
      now += 1;
    }
    expect(pauses).toEqual([30, 60, 120, 240, 480, 960, 1_800]);
    await delivery().pass();
    expect([runOf(id).delivery, runOf(id).deliveryCode, runOf(id).deliveryNextMs, posted]).toEqual(['failed', 'gave-up', null, []]);
  });

  it('leaves the work to the dashboard that runs the rules when another one is asked for it', () => {
    const selfId = vi.fn(async () => HERE);
    const clock = vi.fn(() => now);
    const drivers = [runManagedBotAutomation({ now: clock, selfId, sources, wakeChat: () => undefined, wakeDelivery: () => undefined, rooms }), deliverManagedBotRuns({ now: clock, rooms })];
    for (const driver of drivers) driver.wake();
    expect([selfId.mock.calls.length, clock.mock.calls.length]).toEqual([0, 0]);
    for (const driver of drivers) {
      clock.mockClear();
      driver.start();
      driver.stop();
      expect(clock.mock.calls.length + selfId.mock.calls.length).toBeGreaterThan(0);
      selfId.mockClear();
    }
  });

  it('waits for a chat that is not connected yet without counting tries, and keeps its thread from being forgotten', async () => {
    const id = await answered();
    isConnected = false;
    for (let looks = 0; looks < 12; looks++) {
      await delivery().pass();
      now += 31_000;
    }
    expect(runOf(id)).toMatchObject({ delivery: 'pending', deliveryCode: 'room-not-reached', deliveryTries: 0 });
    isConnected = true;
    await delivery().pass();
    expect(runOf(id).delivery).toBe('delivered');
    const before = (await slackStore.get(SLACK.key))!.updatedAt;
    now += 20 * DAY;
    await delivery().pass();
    expect((await slackStore.get(SLACK.key))!.updatedAt).toBeGreaterThan(before);
  });
});

describe('history.ac2', () => {
  it.each([
    ['the connection', 'room-gone', async () => { installs = installs.filter(({ provider }) => provider !== 'slack'); }],
    ['the switch for work from Slack', 'room-off', async () => { config.delegation = false; }],
    ['the project of the thread', 'room-other-project', async () => { await slackStore.update(SLACK.key, (record) => ({ ...record!, projectKey: 'secret' }), now); }],
    ['the bot', 'bot-gone', async () => { setManagedBotState(OPS, 1, 'archive', { id: op(), fingerprint: 'x' }, now); }],
    ['the rule', 'rule-stopped', async (id: string) => { await change(id, 'edit', { destination: GOOGLE }); }],
  ])('blocks the answer after a change of %s, and sends it nowhere else', async (_what, code, revoke) => {
    const id = await answered();
    await revoke(id);
    await delivery().pass();
    now += DAY / 2;
    await delivery().pass();
    expect(posted).toEqual([]);
    expect(records.listManagedBotRuleRuns(id, 1)).toMatchObject([{ state: 'finished', delivery: 'blocked', deliveryCode: code, room: SLACK }]);
  });

  it('starts no agent for a thread that is gone, and says that the chat refused an answer', async () => {
    const id = await live();
    const other = await answered();
    meets = [() => { throw new SlackApiError('refused', 'not in the channel'); }];
    await delivery().pass();
    expect((await shown(other)).runs).toMatchObject([{ state: 'finished', delivery: { state: 'failed', reason: 'The chat did not take it. Overdeck may not write there any more.' } }]);
    installs = [];
    const before = messages().length;
    await change(id, 'run');
    await runs().pass();
    expect([runOf(id).state, runOf(id).code, messages().length]).toEqual(['skipped', 'room-gone', before]);
  });

  it('shows a canceled run apart from what became of its answer', async () => {
    const working = await live();
    await change(working, 'run');
    await runs().pass();
    const { id: run, messageId } = runOf(working);
    const operationId = op();
    expect((await change(working, 'cancel', { run, operationId })).status).toBe(200);
    expect((await change(working, 'cancel', { run, operationId })).status).toBe(200);
    expect(stopped).toEqual([messageId]);
    await runs().pass();
    await delivery().pass();
    expect((await shown(working)).runs).toMatchObject([{ state: 'canceled', delivery: null }]);

    // The work is done and only its answer waits.
    const done = await answered();
    expect((await change(done, 'cancel', { run: runOf(done).id })).status).toBe(200);
    await delivery().pass();
    expect((await shown(done)).runs).toMatchObject([{ state: 'finished', delivery: { state: 'canceled', reason: 'Somebody stopped it.' } }]);
    expect(posted).toEqual([]);
    expect(await change(done, 'cancel', { run: runOf(done).id })).toMatchObject({ status: 409, body: { code: 'run-over' } });
    expect(await change(done, 'cancel', { run })).toMatchObject({ status: 404, body: { code: 'unknown-run' } });
  });

  it('ends the next try of an answer that may be there, also while the thread is looked at', async () => {
    for (const isLooking of [false, true]) {
      const id = await answered();
      meets = [() => { throw new SlackApiError('unavailable', 'no answer'); }];
      await delivery().pass();
      expect(runOf(id)).toMatchObject({ delivery: 'unknown', deliveryNextMs: expect.any(Number) });
      const stop = () => change(id, 'cancel', { run: runOf(id).id });
      now += 31_000;
      if (isLooking) {
        const look = delivery().pass();
        expect((await stop()).status).toBe(200);
        await look;
      } else expect((await stop()).status).toBe(200);
      now += DAY / 2;
      await delivery().pass();
      expect(posted).toEqual([]);
      expect((await shown(id)).runs).toMatchObject([{ state: 'finished', delivery: { state: 'unknown', nextAt: null } }]);
      expect(await stop()).toMatchObject({ status: 409, body: { code: 'run-over' } });
    }
  });

  it('runs one that is over once more as a new run, once for each request', async () => {
    const id = await live();
    await change(id, 'run');
    const first = runOf(id).id;
    expect(await change(id, 'rerun', { run: first })).toMatchObject({ status: 409, body: { code: 'run-open' } });
    await change(id, 'cancel', { run: first });
    now += 1_000;
    const body = { run: first, operationId: op() };
    for (let times = 0; times < 2; times++) expect((await change(id, 'rerun', body)).status).toBe(200);
    expect(records.listManagedBotRuleRuns(id, 50).map(({ state, cause }) => [state, cause])).toEqual([['due', 'manual'], ['canceled', 'manual']]);
    await change(id, 'pause');
    expect(await change(id, 'rerun', { run: first })).toMatchObject({ status: 409, body: { code: 'not-enabled' } });
  });
});

describe('the choice of a thread', () => {
  it('shows the operator every connected thread, and the words for it come from the chat', async () => {
    expect((await rules.listRooms(OWNER)).body).toMatchObject({ rooms: [{ door: 'slack', key: SLACK.key, label: '#dev in Slack' }, { door: 'google-chat', label: 'a Google Chat space' }] });
    const { body } = await save(OWNER, { ...SLACK, label: 'a private place' });
    expect(body).toMatchObject({ rule: { destination: { label: '#dev in Slack' } }, preview: { destination: { label: 'A thread in #dev in Slack', readers: ['everybody who can read #dev in Slack'] } } });
  });

  it('refuses a thread of somebody else, of another project, and one nobody knows', async () => {
    authority.insertManagedBotGrant({ id: 'mbg_ada', botId: OPS, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request', 'reply'], projects: ['overdeck'] }, null, now);
    expect((await rules.listRooms(member('ada'))).body).toEqual({ rooms: [] });
    expect(await save(member('ada'), SLACK)).toMatchObject({ status: 400, body: { code: 'destination-not-allowed' } });
    expect((await rules.listRooms(null)).status).toBe(403);
    expect(await save(OWNER, { ...SLACK, key: 'T1|C9-1.2' })).toMatchObject({ status: 400 });
    await slackStore.update(SLACK.key, (record) => ({ ...record!, projectKey: 'other' }), now);
    expect(await save(OWNER, SLACK)).toMatchObject({ status: 400, body: { error: 'The thread works on another project.' } });
  });
});
