/**
 * PAN-8213 WI-3: a change at a vendor goes to its one owner, and to nobody else. The database, the log, the broker, the chats
 * and the routes are real. The agent behind the owner and the vendor are fakes, because no live account belongs in a test.
 */
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { VendorWriteRequest } from '@overdeck/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../../../dashboard/server/routes/dashboard-auth.js';
import type { RelayMessage } from '../../../dashboard/server/services/delegation-conversations.js';
import type { TagEditor, TargetCandidate } from '../tags-catalog.js';

const TEST_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'pan-8213-route-')));
vi.stubEnv('OVERDECK_HOME', join(TEST_HOME, '.overdeck'));
vi.stubEnv('HOME', TEST_HOME);

// The launch does this after it has closed the sandbox around the agent.
vi.mock('../../overdeck/managed-bot-authority-records.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../overdeck/managed-bot-authority-records.js')>();
  return {
    ...actual,
    startManagedBotJob: (...args: Parameters<typeof actual.startManagedBotJob>) => {
      const access = actual.startManagedBotJob(...args);
      if (access.ok) actual.confirmManagedBotBoundary(args[1]);
      return access;
    },
  };
});

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../overdeck/infra.js');
const { getManagedBot, insertManagedBot, setManagedBotState } = await import('../../overdeck/managed-bot-records.js');
const { getManagedBotChat, getManagedBotChatMessage } = await import('../../overdeck/managed-bot-chat-records.js');
const { getManagedBotEffect } = await import('../../overdeck/managed-bot-effect-records.js');
const { managedBotJobOfSession } = await import('../../overdeck/managed-bot-runner.js');
const conversations = await import('../../overdeck/conversations.js');
const { invalidateProjectsConfigCache } = await import('../../projects.js');
const { admissionManagedBotAuthority } = await import('../../../dashboard/server/services/managed-bots/authority-admission.js');
const { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } = await import('../../../dashboard/server/services/managed-bots/authority-effects.js');
const { bindingManagedBotChats, defaultManagedBotChatsDeps } = await import('../../../dashboard/server/services/managed-bots/chats-binding.js');
const { defaultManagedBotResumeDeps, resumeManagedBotChats } = await import('../../../dashboard/server/services/managed-bots/chats-resume.js');
const { abilitiesManagedBotMemory, defaultManagedBotAbilitiesDeps, managedBotToolExecutor } = await import('../../../dashboard/server/services/managed-bots/memory-abilities.js');
const { managedBotNeedsYouRows } = await import('../../../dashboard/server/services/needs-you-feed.js');
const { routingOwnerWrites } = await import('../../../dashboard/server/services/managed-bots/write-route.js');
const { startMatchedWorker } = await import('../../../dashboard/server/routes/workers.js');
const { readRemoteStandIn } = await import('../../agents/worker/remote-standin.js');
const { beginStartAttempt, claimKeptMessages, finishStart } = await import('../../overdeck/kept-start.js');
const { catalogTags } = await import('../tags-catalog.js');
const { latestWorkerReport } = await import('../../agents/worker/report.js');
const { ledgerLog } = await import('../log-ledger.js');
const { forReader } = await import('../log-query.js');
const { accountOfServer, assignOwner, listOwnerships, transferOwner } = await import('../owner-assign.js');
const { noteOwnerDenial } = await import('../owner-log.js');
const { getWrite, listOpenWrites, WRITE_REQUEST_MS, writeOfWorker } = await import('../owner-route.js');
const { vendorsNamedIn } = await import('../owner-vendors.js');
const { applyPolicy } = await import('../policy-apply.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const [OPS, DOCS] = [`mb_${'a'.repeat(32)}`, `mb_${'b'.repeat(32)}`] as const;
const OPERATOR: TagEditor = { id: HERE, label: 'Ed', administers: true };
const OWNER: DashboardCredential = { kind: 'root-session' };
const AGENT = { kind: 'token', tokenId: 'agent', agentId: 'agent-shop-1', agentKind: 'agent', scopes: ['operate'] } as unknown as DashboardCredential;
const KEY = ['key', 'write', 'w1'.repeat(12)].join('-');
const PROJECT = join(TEST_HOME, 'shop');
const SERVER = { url: 'https://mcp.github.example/mcp', headers: { Authorization: `Bearer ${KEY}` } };

let now: number;
let operations = 0;
const op = (): string => `operation-${++operations}`;
/** What the vendor was asked to do, and by which bot in the chain. */
let vendorCalls: string[];
let vendorAnswer: 'done' | 'unknown';
/** The sessions of the bots: what each was told. */
let sessions: Map<string, { rows: RelayMessage[]; turnEnded: boolean; alive: boolean }>;

const target = (id: string, name: string, tags: string[] = []): TargetCandidate & { tags: string[] } => ({
  id: `${HERE}/${id}`, kind: 'bot', hostId: HERE, hostLabel: 'Desk', name, ownerId: `operator:${HERE}`, aliases: [], description: null, reachability: 'reachable', closed: null, tags,
}) as never;
const CANDIDATES = [target(OPS, 'Ops', ['releases']), target(DOCS, 'Docs')];

const sessionOf = (name: string) => {
  if (!sessions.has(name)) sessions.set(name, { rows: [], turnEnded: true, alive: false });
  return sessions.get(name)!;
};
const row = (role: string, text: string): RelayMessage => ({ role, text, createdAt: new Date(now).toISOString() });

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const abilityDeps = {
  ...defaultManagedBotAbilitiesDeps(), now: () => now, selfId: async () => HERE, notify: () => {},
  listTools: async () => ({ kind: 'tools' as const, tools: [{ name: 'close_issue', definition: 'd1', description: 'Close', readOnly: false, inputSchema: { type: 'object' } }] }),
  callTool: async (_server: unknown, operation: string) => {
    vendorCalls.push(operation);
    return vendorAnswer === 'done' ? { kind: 'done' as const, isError: false, text: 'Closed' } : { kind: 'unknown' as const };
  },
} as unknown as ReturnType<typeof defaultManagedBotAbilitiesDeps>;
const baseEffects = defaultManagedBotEffectsDeps(() => now);
const effects = effectsManagedBotAuthority(admission, { ...baseEffects, executors: { ...baseEffects.executors, 'tool.call': managedBotToolExecutor(abilityDeps) }, projectForbids: () => false });
const abilities = abilitiesManagedBotMemory(admission, abilityDeps);
const stopConversation = async (name: string): Promise<void> => {
  sessionOf(name).alive = false;
  conversations.markConversationEnded(name);
};
const resume = resumeManagedBotChats(admission, effects, {
  ...defaultManagedBotResumeDeps(), now: () => now, selfId: async () => HERE, workingDirectory: async () => TEST_HOME, launchConversation: () => undefined, stopConversation,
  isAlive: async ({ name }) => sessionOf(name).alive,
  resume: async (name) => {
    sessionOf(name).alive = true;
    conversations.markConversationActive(name);
    return { status: 200, body: null };
  },
  message: async (name, text) => {
    sessionOf(name).rows.push(row('user', text));
    sessionOf(name).turnEnded = false;
    return { status: 200, body: { ok: true } };
  },
  hasTranscript: async () => true,
  evidence: async ({ name }, mark) => (sessionOf(name).rows.some(({ role, text }) => role === 'user' && text.includes(mark)) ? 'delivered' : 'absent'),
  limitedUntil: async () => null,
  readers: {
    activity: async (name) => ({ kind: 'read', isWorking: !sessionOf(name).turnEnded, turnEnded: sessionOf(name).turnEnded, lastMessageId: String(sessionOf(name).rows.length) }),
    recentMessages: async (name) => sessionOf(name).rows,
  },
  canRun: () => true, isDraining: () => false, toHost: async () => { throw new Error('no other computer in this test'); },
});
/** A new one is a dashboard that starts again. */
const routing = () => routingOwnerWrites(admission, {
  now: () => now,
  chats: (request) => bindingManagedBotChats({ identify: () => admission.identify({ via: 'write', request }), rightsAt: admission.rightsAt }, { ...defaultManagedBotChatsDeps(() => undefined), now: () => now, selfId: async () => HERE, stopConversation }),
  stopSession: stopConversation,
  policy: (issueId) => applyPolicy({ issueId }, { directory: async () => CANDIDATES as never }),
});
let writes: ReturnType<typeof routing>;

async function ask(body: Record<string, unknown> = {}, credential: DashboardCredential | null = AGENT): Promise<any> {
  const answer = await startMatchedWorker(credential, { issueId: 'SHOP-1', prompt: 'Close issue 7, it is done.', capabilities: ['write:github'], ...(credential === AGENT ? { parentId: 'agent-shop-1' } : {}), ...body }, {
    writes, targets: async () => [], policy: (job) => applyPolicy(job, { directory: async () => CANDIDATES as never }),
  });
  await settle();
  return { ...answer.body as object, status: answer.status };
}
/** What the start driver does: it launches the agent and hands over the first message. */
function launch(name: string | null): void {
  if (name === null || !conversations.getConversationByName(name)?.awaitingStart) return;
  const token = beginStartAttempt(name)!;
  const [first] = claimKeptMessages(name, token);
  Object.assign(sessionOf(name), { alive: true, turnEnded: false });
  sessionOf(name).rows.push(row('user', first!.text));
  finishStart(name, token);
}
/** Lets the requests and the chats go on. */
async function settle(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    now += 31_000;
    await writes.pass();
    await resume.pass();
    for (const { chatId } of listOpenWrites()) launch(chatId === null ? null : getManagedBotChat(chatId)!.conversation);
  }
  await writes.pass();
}
const requestOf = (workerId: string) => writeOfWorker(workerId)!;
/** The session of the owner that works on a request. */
const sessionNameOf = (workerId: string): string => getManagedBotChat(requestOf(workerId).chatId!)!.conversation!;
const credentialOf = (name: string) => ({ kind: 'token', tokenId: 't', agentId: name, agentKind: 'conversation', scopes: ['read:state', 'tell'] }) as unknown as DashboardCredential;
async function propose(workerId: string, tool: string, operationId = op()): Promise<any> {
  const { status, body } = await effects.propose(credentialOf(sessionNameOf(workerId)), { action: 'tool.call', resource: tool, args: { id: '7' }, operationId });
  return { ...body as object, status };
}
async function says(workerId: string, text: string): Promise<void> {
  const session = sessionOf(sessionNameOf(workerId));
  session.rows.push(row('assistant', text));
  session.turnEnded = true;
  await settle();
}
const decideStep = (effectId: string, decision: 'approve' | 'deny') => effects.decide(OWNER, effectId, { decision, digest: getManagedBotEffect(effectId)!.digest });
async function allow(bot: string): Promise<string> {
  const view = (await abilities.view(OWNER, bot)).body as any;
  const account = view.accounts.find((entry: any) => entry.vendor === 'github').id;
  const offer = ((await abilities.offers(OWNER, bot, { account })).body as any).operations[0];
  return ((await abilities.allow(OWNER, bot, { account, operation: offer.name, definition: offer.definition, operationId: op() })).body as any).tool.id;
}
const chainOf = (workerId: string) => ledgerLog.list({ workerId }, { limit: 1 })[0]!;
const stepsIn = (workerId: string) => chainOf(workerId).decisions.map(({ kind, code, by }: any) => [kind, code ?? null, by ?? null].join(' '));
const decide = (request: VendorWriteRequest, body: Record<string, unknown>, who: TagEditor | null = OPERATOR) => writes.decide(who, request.id, { revision: request.revision, ...body }, async () => CANDIDATES);
const reassign = (request: VendorWriteRequest) => decide(request, { choice: 'reassign', owner: `${HERE}/${DOCS}`, ownerRevision: request.ownerRevision });

/** The one connected server of the project. */
function connect(server: typeof SERVER): void {
  writeFileSync(join(TEST_HOME, '.overdeck', 'projects.yaml'), JSON.stringify({ projects: { shop: {
    name: 'Shop', path: PROJECT, issue_prefix: 'SHOP', mcp_servers: [{ github: { type: 'http', ...server } }],
  }, site: { name: 'Site', path: join(TEST_HOME, 'site'), issue_prefix: 'SITE' } } }));
  invalidateProjectsConfigCache();
}

beforeEach(() => {
  now = Date.now();
  vendorCalls = [];
  vendorAnswer = 'done';
  sessions = new Map();
  closeOverdeckDatabase();
  for (const name of readdirSync(TEST_HOME)) rmSync(join(TEST_HOME, name), { recursive: true, force: true });
  for (const dir of [PROJECT, join(TEST_HOME, 'site'), join(TEST_HOME, '.overdeck')]) mkdirSync(dir, { recursive: true });
  connect(SERVER);
  const agent = join(TEST_HOME, '.overdeck', 'agents', 'agent-shop-1');
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, 'state.json'), JSON.stringify({ id: 'agent-shop-1', issueId: 'SHOP-1', workspace: PROJECT, role: 'work', harness: 'claude-code', model: 'claude-sonnet-5-6', status: 'running', startedAt: new Date(now).toISOString() }));
  for (const [id, name] of [[OPS, 'Ops'], [DOCS, 'Docs']] as const) {
    insertManagedBot({
      id, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['shop'], skills: [],
    }, { id: op(), fingerprint: name }, now);
  }
  catalogTags.edit(OPERATOR, CANDIDATES[0]!, 0, { tags: ['releases'] }, now);
  writes = routing();
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

/** The owner has the tool, and then the vendor. */
async function own(bot = OPS): Promise<string> {
  assignOwner(OPERATOR, { vendor: 'github', account: 'acme', revision: 0 }, CANDIDATES.find(({ id }) => id.endsWith(bot))!, [{ ...SERVER, access: 'write' }], now);
  now += 1_000;
  return allow(bot);
}
const pause = (bot: string, action: 'pause' | 'resume'): void => {
  expect(setManagedBotState(bot, getManagedBot(bot)!.revision, action, { id: op(), fingerprint: op() }, now)).toMatchObject({ kind: 'saved' });
};

describe('route.ac1: one chain with the owner, the requester and the decision', () => {
  it('goes to the owner, waits for the operator, and brings the result back', async () => {
    const tool = await own();
    const answer = await ask();
    expect(answer).toMatchObject({ status: 200, vendor: 'github', account: 'acme', replayed: false });
    // The requester does not learn who the owner is.
    expect(JSON.stringify(answer)).not.toMatch(/Ops|mb_/);
    const told = sessionOf(sessionNameOf(answer.id)).rows[0]!.text;
    for (const part of ['GitHub, account acme', 'agent-shop-1', 'SHOP-1', '> Close issue 7, it is done.']) expect(told).toContain(part);

    const { effect } = await propose(answer.id, tool, 'the-same-step-1');
    expect(effect).toMatchObject({ status: 'waiting' });
    await says(answer.id, 'It waits for a decision.');
    expect(vendorCalls).toEqual([]);
    expect((await readRemoteStandIn(answer.id))!.state).toBe('running');

    expect(await decideStep(effect.id, 'approve')).toMatchObject({ status: 200 });
    await settle();
    // The owner hears of the decision, and reads the result with the same operation id. Nothing runs twice.
    expect(sessionOf(sessionNameOf(answer.id)).rows.at(-1)).toMatchObject({ role: 'user', text: expect.stringContaining('the same operationId') });
    await propose(answer.id, tool, 'the-same-step-1');
    await says(answer.id, 'Issue 7 is closed.');
    expect(vendorCalls).toEqual(['close_issue']);

    expect(await latestWorkerReport(answer.id)).toMatchObject({ status: 'done', body: expect.stringMatching(/> Issue 7 is closed\.[\s\S]*- close_issue: done/) });
    expect(await readRemoteStandIn(answer.id)).toMatchObject({ state: 'exited', ownerWrite: { outcome: 'completed' } });
    const chain = chainOf(answer.id);
    expect(chain).toMatchObject({ caller: { kind: 'agent', id: 'agent-shop-1' }, route: 'owner', outcome: 'completed', selection: { write: { vendor: 'github', account: 'acme', owner: { label: 'Ops' }, revision: 1 }, policy: { revision: 0 } } });
    expect(stepsIn(answer.id)).toEqual(expect.arrayContaining(['decided approve operator', 'granted  ', 'wrote done ']));
    expect(stepsIn(answer.id).indexOf('decided approve operator')).toBeLessThan(stepsIn(answer.id).indexOf('granted  '));
    // The key is in no table.
    const db = getOverdeckDatabase();
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()) expect(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()), name).not.toContain(KEY);
  });

  it('keeps the whole chain with a key that was renewed, and the operator registers that one', async () => {
    await own();
    const renewed = { ...SERVER, headers: { Authorization: `Bearer ${['key', 'renewed', 'n1'.repeat(12)].join('-')}` } };
    connect(renewed);
    expect(accountOfServer(renewed, now)).toBeNull();
    // A tool is allowed for one key, so the operator allows it again.
    const tool = await allow(OPS);
    const answer = await ask();
    const { effect } = await propose(answer.id, tool, 'the-renewed-step');
    expect(effect).toMatchObject({ status: 'waiting' });
    await decideStep(effect.id, 'approve');
    await settle();
    expect(vendorCalls).toEqual(['close_issue']);
    expect(stepsIn(answer.id)).toEqual(expect.arrayContaining(['decided approve operator', 'granted  ', 'wrote done ']));

    const [{ revision }] = listOwnerships(now) as [{ revision: number }];
    expect(assignOwner(OPERATOR, { vendor: 'github', account: 'acme', revision }, CANDIDATES[0]!, [{ ...renewed, access: 'write' }], now)).toMatchObject({ state: 'active', owner: { name: 'Ops' }, writeKeys: 1 });
    expect(accountOfServer(renewed, now)).toMatchObject({ account: 'acme', access: 'write' });
    expect(accountOfServer(SERVER, now)).toBeNull();
    // What the operator allowed this owner stays.
    await says(answer.id, 'Issue 7 is closed.');
    const next = await ask({ prompt: 'Close issue 8.' });
    expect((await propose(next.id, tool)).effect).toMatchObject({ status: 'waiting' });
  });

  it('a no and a result that nobody knows end it with that, and never run again', async () => {
    const tool = await own();
    const denied = await ask();
    const first = await propose(denied.id, tool);
    await decideStep(first.effect.id, 'deny');
    await says(denied.id, 'They said no.');
    await says(denied.id, 'Nothing was changed.');
    expect(chainOf(denied.id)).toMatchObject({ outcome: 'rejected' });
    expect(stepsIn(denied.id)).toContain('decided deny operator');
    expect(vendorCalls).toEqual([]);

    vendorAnswer = 'unknown';
    const lost = await ask({ prompt: 'Close issue 8.' });
    const second = await propose(lost.id, tool);
    await decideStep(second.effect.id, 'approve');
    await says(lost.id, 'No answer came.');
    await says(lost.id, 'I do not know.');
    expect(chainOf(lost.id)).toMatchObject({ outcome: 'unknown-delivery' });
    expect(vendorCalls).toEqual(['close_issue']);
  });

  it('only the operator and the agents here ask, for their own issue, without a secret, and once', async () => {
    await own();
    const member = { kind: 'member', tokenId: 't', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] } as unknown as DashboardCredential;
    expect(await ask({}, member)).toMatchObject({ status: 403 });
    expect(await ask({ issueId: 'SHOP-2' })).toMatchObject({ status: 403, code: 'not-your-issue' });
    expect(await ask({ prompt: `Use ${KEY}.` })).toMatchObject({ status: 409, code: 'holds-a-credential' });
    expect(await ask({ prompt: `Use ${['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')}.` })).toMatchObject({ status: 400, code: 'holds-a-credential' });
    for (const [body, code] of [
      [{ target: `${HERE}/${DOCS}` }, 'not-the-owner'], [{ account: 'other' }, 'no-owner'], [{ capabilities: ['write:slack'] }, 'no-owner'], [{ capabilities: ['write:github', 'legal'] }, 'capability-mismatch'],
      [{ capabilities: ['write:github', 'write:slack'] }, 'bad-request'], [{ model: 'claude-opus-5-6' }, 'bad-request'], [{ capabilities: ['code'], account: 'acme' }, 'bad-request'],
    ] as const) expect(await ask(body), code).toMatchObject({ code });
    expect(listOpenWrites()).toEqual([]);

    const answer = await ask({ capabilities: ['write:GitHub', 'releases'], target: `${HERE}/${OPS}` });
    expect(await ask({ capabilities: ['write:github'] })).toMatchObject({ id: answer.id, replayed: true });
    expect(listOpenWrites()).toHaveLength(1);
    expect((await ask({}, OWNER)).id).not.toBe(answer.id);
  });

  it('keeps who was refused, and hides the owner from everybody without the whole log', async () => {
    await own();
    await noteOwnerDenial({ actorId: 'agent-shop-1', issueId: 'SHOP-1', vendors: ['github'], what: 'A key', code: 'vendor-owned', reason: 'Another agent writes there.' });
    await noteOwnerDenial({ actorId: 'agent-shop-1', issueId: 'SHOP-1', vendors: ['github'], what: 'A key', code: 'vendor-owned', reason: 'Another agent writes there.' });
    // `LINEAR_API_KEY` has words in it that are no vendor, and nobody owns Linear.
    await noteOwnerDenial({ actorId: 'agent-shop-1', issueId: 'SHOP-1', vendors: [...vendorsNamedIn('LINEAR_API_KEY'), 'github'], what: 'A key', code: 'vendor-owned', reason: 'Another agent writes there.' });
    expect(ledgerLog.list({}, { limit: 10 })).toMatchObject([{ route: 'owner', capabilities: ['write:github'], outcome: 'refused', caller: { id: 'agent-shop-1' } }]);
    const { id } = await ask();
    expect(JSON.stringify(forReader('all', chainOf(id)))).toContain('Ops');
    expect(JSON.stringify(forReader({ callerId: 'agent-shop-1' }, chainOf(id)))).not.toMatch(/Ops|mb_/);
  });
});

describe('route.ac2: an owner that cannot work makes one question, and nobody else writes', () => {
  it('asks the operator once, and goes on by itself when the owner is back', async () => {
    const tool = await own();
    pause(OPS, 'pause');
    const answer = await ask();
    await settle(5);
    writes = routing();
    await settle();
    expect(writes.blocked()).toMatchObject([{ blocked: 'paused', owner: { name: 'Ops' }, requester: 'agent-shop-1', begun: false }]);
    expect(stepsIn(answer.id).filter((step) => step.startsWith('asked'))).toEqual(['asked paused ']);
    const rows = managedBotNeedsYouRows().filter(({ key }) => key.startsWith('entry:vendor-write:'));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('Close issue 7');
    expect([sessions.size, vendorCalls]).toEqual([0, []]);

    const [request] = writes.blocked();
    await expect(decide(request!, { choice: 'cancel' }, null)).rejects.toMatchObject({ code: 'not-allowed' });
    await expect(decide({ ...request!, revision: 0 }, { choice: 'cancel' })).rejects.toMatchObject({ code: 'stale-revision' });
    await decide(request!, { choice: 'wait' });
    expect(managedBotNeedsYouRows().filter(({ key }) => key.startsWith('entry:vendor-write:'))).toEqual([]);
    expect(stepsIn(answer.id)).toContain('decided wait operator');

    pause(OPS, 'resume');
    await settle();
    expect((await propose(answer.id, tool)).effect).toMatchObject({ status: 'waiting' });
  });

  it('another owner gets it only when the operator says so', async () => {
    await own();
    pause(OPS, 'pause');
    const { id } = await ask();
    await reassign(writes.blocked()[0]!);
    await settle();
    expect(listOwnerships(now)).toMatchObject([{ owner: { name: 'Docs' }, revision: 2 }]);
    expect(requestOf(id)).toMatchObject({ owner: { name: 'Docs' }, ownerRevision: 2, blocked: null });
    expect(getManagedBotChat(requestOf(id).chatId!)!.botId).toBe(DOCS);
    expect(stepsIn(id)).toEqual(expect.arrayContaining(['asked paused ', 'decided reassign operator']));
    expect(chainOf(id).selection.write).toMatchObject({ owner: { label: 'Docs' }, revision: 2 });
  });

  it('an approval from before does not survive another owner, and a change that was begun goes to nobody', async () => {
    const tool = await own();
    const { id } = await ask();
    const { effect } = await propose(id, tool);
    pause(OPS, 'pause');
    await settle();
    const [request] = writes.blocked();
    expect(request).toMatchObject({ begun: true });
    await expect(reassign(request!)).rejects.toMatchObject({ code: 'begun' });

    transferOwner(OPERATOR, { vendor: 'github', account: 'acme', revision: 1 }, CANDIDATES[1]!, now);
    pause(OPS, 'resume');
    const late = await decideStep(effect.id, 'approve');
    expect(late.status).not.toBe(200);
    await settle();
    expect(vendorCalls).toEqual([]);
    expect(getWrite(requestOf(id).id)).toMatchObject({ over: true, owner: { name: 'Ops' } });
    expect(chainOf(id)).toMatchObject({ outcome: 'failed' });
    expect(getManagedBotEffect(effect.id)!.status).not.toBe('waiting');
  });

  it('ends after a day, when it is canceled, and when the requester stops it', async () => {
    await own();
    pause(OPS, 'pause');
    const [late, canceled, stopped] = [await ask(), await ask({ prompt: 'Close issue 8.' }), await ask({ prompt: 'Close issue 9.' })];
    await decide(writes.blocked().find((request) => request.id === requestOf(canceled.id).id)!, { choice: 'cancel' });
    expect(await writes.stop(stopped.id)).toBe(true);
    expect(await writes.stop(stopped.id)).toBe(false);
    now += WRITE_REQUEST_MS;
    await settle();
    expect([late, canceled, stopped].map(({ id }) => chainOf(id).outcome)).toEqual(['timed-out', 'canceled', 'stopped']);
    expect(writes.blocked()).toEqual([]);
    expect(await latestWorkerReport(late.id)).toMatchObject({ status: 'failed', body: expect.stringContaining('Nobody else got it') });
    expect([sessions.size, vendorCalls]).toEqual([0, []]);
  });

  it('an owner that does not work on the project gets nothing', async () => {
    await own();
    await ask({ issueId: 'SITE-1' }, OWNER);
    expect(writes.blocked()).toMatchObject([{ blocked: 'other-project', projectKey: 'site', requester: 'the operator' }]);
    expect(sessions.size).toBe(0);
  });

  it('a message that is stored is not sent again after a restart', async () => {
    await own();
    const { id } = await ask();
    const { messageId } = requestOf(id);
    getOverdeckDatabase().prepare('UPDATE vendor_write_requests SET message_id = NULL, chat_id = NULL, round = 0').run();
    writes = routing();
    await writes.pass();
    expect(requestOf(id).messageId).toBe(messageId);
    expect(getManagedBotChatMessage(messageId!)!.attempt).toBe(1);
  });
});
