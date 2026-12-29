import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentState } from '../../agents/agent-state-read.js';
import type { MessageDeliveryOutcome } from '../../agents/messaging.js';
import type { ProjectConfig } from '../../projects.js';
import type { PromptSender } from '../../terminal-backends/types.js';
import type { ContinueItemsMap } from '../../xbrief/continue-state.js';
import type { XBriefDocument } from '../../xbrief/types.js';
import { listFollowUps, type FollowUpOutcome } from '../acceptance-follow-up-store.js';
import type { AcceptanceReceipt } from '../factory-receipts.js';
import { buildIssueAcceptanceView } from '../factory-results.js';
import {
  answerFollowUp,
  composeFollowUpMessage,
  previewFollowUp,
  sendFollowUp,
  type FollowUpDeps,
  type FollowUpPreviewInput,
  type FollowUpSendInput,
} from '../acceptance-follow-up.js';

const HEAD = 'b'.repeat(40);
const OLD = 'a'.repeat(40);
const E1 = '11111111-1111-4111-8111-111111111111';
const E2 = '22222222-2222-4222-8222-222222222222';
const WORK = 'agent-pan-1';
const OPERATOR: PromptSender = { id: `conv-operator-${process.pid}` };

function receipt(overrides: Partial<AcceptanceReceipt> = {}): AcceptanceReceipt {
  return {
    version: 1,
    evaluationId: E1,
    projectKey: 'proj',
    issueId: 'PAN-1',
    criterion: { itemId: 'sync', subItemId: 'sync.ac1' },
    scenarioId: 'offline-reconnect',
    scenarioDigest: 'sha256:s',
    environment: 'local',
    scenario: {
      id: 'offline-reconnect', title: 'Offline reconnect', version: '1', expected: 'queued edits are sent once after reconnect',
      owner: 'qa', criticality: 'high', environment: 'local', runner: { path: 'acceptance/offline.mjs' },
    },
    commit: HEAD,
    repoKey: 'proj',
    baseCommit: 'c'.repeat(40),
    outcome: 'fail',
    reason: 'assertion-failed',
    observations: [
      { name: 'reconnects', expected: 'connected', actual: 'connected', passed: true },
      { name: 'edits sent', expected: '3 edits, each once', actual: '6 edits, each twice', passed: false },
    ],
    fixtures: null,
    evaluator: { kind: 'process', interpreter: 'node', runnerPath: null, runnerBlob: null, timeoutMs: 1, exitCode: 1, durationMs: 1 },
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: '2026-12-01T10:00:01.000Z',
    evidence: { uri: `overdeck-evidence://proj/PAN-1/${E1}`, files: [], dropped: [] },
    ...overrides,
  };
}

const DOC = {
  plan: {
    items: [{
      id: 'sync',
      title: 'Sync queued edits',
      status: 'completed',
      narrative: { Action: 'Send queued edits after the connection returns.' },
      metadata: { files_scope: ['src/sync.ts', 'src/queue.ts'] },
      items: [{
        id: 'sync.ac1', title: 'Edits made offline arrive once', status: 'completed',
        metadata: { kind: 'acceptance_criterion', scenario: 'offline-reconnect', scenarioDigest: 'sha256:s' },
      }],
    }],
  },
} as unknown as XBriefDocument;

function agent(overrides: Partial<AgentState> = {}): AgentState {
  return { id: WORK, issueId: 'PAN-1', workspace: '/ws/pan-1', role: 'work', model: 'm', status: 'running', startedAt: 'x', ...overrides } as AgentState;
}

interface World {
  receipts: AcceptanceReceipt[];
  items: ContinueItemsMap;
  agents: AgentState[];
  workers: Array<{ id: string; name: string | null }>;
  conversations: Record<string, { issueId: string | null }>;
  remote: Record<string, string>;
  dead: string[];
  unsure: string[];
  goneFolders: string[];
  suspended: string[];
  enabled: boolean;
  doc: XBriefDocument | null;
  head: string | null;
}

function world(overrides: Partial<World> = {}): World {
  return {
    receipts: [receipt()], items: { sync: { claimedBy: WORK } }, agents: [agent()], workers: [], conversations: {}, remote: {},
    dead: [], unsure: [], goneFolders: [], suspended: [], enabled: true, doc: DOC, head: HEAD, ...overrides,
  };
}

function deps(w: World): Partial<FollowUpDeps> {
  return {
    project: () => ({ path: '/projects/proj', config: { name: 'proj', path: '/projects/proj', verification: { acceptance: { enabled: w.enabled } } } as ProjectConfig }),
    projectOfIssue: () => 'proj',
    readIssuePlan: async () => (w.doc ? { doc: w.doc, items: w.items } : null),
    git: async () => w.head,
    exists: async (path) => !w.goneFolders.includes(path),
    listReceipts: async () => w.receipts,
    readReceipt: async (_p, _i, id) => w.receipts.find((r) => r.evaluationId === id) ?? null,
    getAgentState: (id) => w.agents.find((a) => a.id === id) ?? null,
    listAgentStates: async () => w.agents,
    listWorkers: async () => w.workers,
    remoteMachineOf: async (id) => w.remote[id] ?? null,
    getConversation: (id) => (w.conversations[id] ? { tmuxSession: id, issueId: w.conversations[id].issueId } : null),
    isSuspended: (id) => w.suspended.includes(id),
    isAlive: async (id) => {
      if (w.unsure.includes(id)) return { alive: false, reason: 'runtime-indeterminate' };
      return w.dead.includes(id) ? { alive: false, reason: 'no-session' } : { alive: true, paneAlive: true };
    },
  };
}

const INPUT: FollowUpPreviewInput = { projectKey: 'proj', issueId: 'pan-1', evaluationId: E1, sender: OPERATOR, operator: true };
const preview = (w: World, input: Partial<FollowUpPreviewInput> = {}) => previewFollowUp({ ...INPUT, ...input }, deps(w));

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'follow-up-'));
  vi.stubEnv('OVERDECK_HOME', home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('previewFollowUp: the owner', () => {
  it('names the claiming work agent and the message, and stores nothing', async () => {
    const result = await preview(world());
    expect(result.refusal).toBeNull();
    expect(result.ownerState).toBe('ready');
    expect(result.owner).toMatchObject({ id: WORK, kind: 'work', state: 'ready', running: true });
    expect(result.target?.id).toBe(WORK);
    expect(result.message).toContain('ACCEPTANCE FOLLOW-UP 1 for PAN-1: Edits made offline arrive once');
    await expect(access(join(home, 'acceptance', 'followups'))).rejects.toThrow();
  });

  it.each<[string, Partial<World>, string, RegExp]>([
    ['cli-*', { items: { sync: { claimedBy: 'cli-4242' } } }, 'unmanaged', /claimed from a shell/],
    ['a conversation without a row', { items: { sync: { claimedBy: 'conv-a' } } }, 'missing', /conv-a/],
    ['a conversation without a live session', { items: { sync: { claimedBy: 'conv-a' } }, conversations: { 'conv-a': { issueId: null } }, dead: ['conv-a'] }, 'missing', /not running/],
    ['a conversation of another issue', { items: { sync: { claimedBy: 'conv-a' } }, conversations: { 'conv-a': { issueId: 'PAN-2' } } }, 'other-issue', /PAN-2/],
    ['an agent without state', { agents: [] }, 'missing', /no record/],
    ['an agent of another issue', { agents: [agent({ issueId: 'PAN-2' })] }, 'other-issue', /PAN-2/],
    ['an agent whose workspace is gone', { goneFolders: ['/ws/pan-1'] }, 'missing', /workspace/],
    ['a paused agent', { agents: [agent({ paused: true, pausedReason: 'budget' })] }, 'on-hold', /paused \(budget\)/],
    ['an agent the operator stopped', { agents: [agent({ status: 'stopped', stoppedByUser: true })], dead: [WORK] }, 'on-hold', /stopped by the operator/],
    ['a suspended agent in backoff', { agents: [agent({ consecutiveFailures: 2 })], suspended: [WORK] }, 'on-hold', /backoff/],
    ['a remote worker', { items: { sync: { claimedBy: 'agent-pan-1-worker-2' } }, remote: { 'agent-pan-1-worker-2': 'rig' } }, 'remote', /rig/],
  ])('reports %s', async (_name, overrides, state, detail) => {
    const result = await preview(world(overrides));
    expect(result.ownerState).toBe(state);
    expect(result.owner?.state).toBe(state);
    expect(result.owner?.detail).toMatch(detail);
    expect(result.refusal).toEqual({ reason: state, detail: result.owner?.detail });
  });

  it('reports an item that nobody claimed, and lists the other agents of the issue', async () => {
    const result = await preview(world({ items: {}, agents: [agent(), agent({ id: 'agent-pan-9', issueId: 'PAN-9' }), agent({ id: 'ext-1' })] }));
    expect(result).toMatchObject({ ownerState: 'unclaimed', owner: null, target: null, refusal: { reason: 'unclaimed' } });
    expect(result.alternatives.map((a) => a.id)).toEqual([WORK]);
  });

  it('keeps a running agent in failure backoff ready', async () => {
    const result = await preview(world({ agents: [agent({ consecutiveFailures: 2 })] }));
    expect(result.owner?.state).toBe('ready');
    expect(result.refusal).toBeNull();
  });

  it('keeps a stopped agent without a hold ready, and says that sending starts it', async () => {
    const result = await preview(world({ agents: [agent({ status: 'stopped' })], dead: [WORK] }));
    expect(result.owner).toMatchObject({ state: 'ready', running: false });
    expect(result.owner?.detail).toMatch(/sending starts it again/i);
  });

  it.each([
    ['an agent', { unsure: [WORK] }],
    ['a conversation', { items: { sync: { claimedBy: 'conv-a' } }, conversations: { 'conv-a': { issueId: null } }, unsure: ['conv-a'] }],
  ])('does not call %s missing when the probe has no answer', async (_name, overrides) => {
    const result = await preview(world(overrides));
    expect(result.owner).toMatchObject({ state: 'ready', running: null });
    expect(result.owner?.detail).toMatch(/not known/);
  });

  it('is ambiguous when a worker named after the item stands beside the claim holder', async () => {
    const worker = 'agent-pan-1-worker-1';
    const result = await preview(world({
      agents: [agent(), agent({ id: worker, role: 'worker' as AgentState['role'] })],
      workers: [{ id: worker, name: 'sync' }, { id: 'agent-pan-1-worker-3', name: 'other' }],
    }));
    expect(result).toMatchObject({ ownerState: 'ambiguous', owner: null, target: null, refusal: { reason: 'ambiguous' } });
    expect(result.candidates.map((c) => c.id)).toEqual([WORK, worker]);
  });

  it('counts a worker that also holds the claim once', async () => {
    const worker = 'agent-pan-1-worker-1';
    const result = await preview(world({
      items: { sync: { claimedBy: worker } },
      agents: [agent({ id: worker, role: 'worker' as AgentState['role'] })],
      workers: [{ id: worker, name: 'sync' }],
    }));
    expect(result.owner).toMatchObject({ id: worker, kind: 'worker', state: 'ready' });
  });

  it('uses the named target and still names the owner', async () => {
    const other = agent({ id: 'agent-pan-1-review', role: 'review' });
    const result = await preview(world({ items: { sync: { claimedBy: 'cli-1' } }, agents: [agent(), other] }), { target: other.id });
    expect(result.owner?.state).toBe('unmanaged');
    expect(result.target).toMatchObject({ id: other.id, state: 'ready' });
    expect(result.refusal).toBeNull();
  });

  it.each(['../x', 'agent-pan-1-nobody'])('reports the named target %s as missing', async (target) => {
    expect((await preview(world(), { target })).refusal?.reason).toBe('missing');
  });
});

describe('previewFollowUp: who may send', () => {
  const issueSender: PromptSender = { id: 'agent-pan-1-lead', issue: 'pan-1', role: 'work' };

  it('refuses a sender of another issue before any read', async () => {
    const readReceipt = vi.fn();
    const result = await previewFollowUp(
      { ...INPUT, sender: { id: 'agent-pan-2', issue: 'PAN-2', role: 'work' }, operator: false },
      { ...deps(world()), readReceipt },
    );
    expect(result.refusal?.reason).toBe('sender-not-allowed');
    expect(result.message).toBeNull();
    expect(readReceipt).not.toHaveBeenCalled();
  });

  it('refuses a sender without an issue that is no conversation', async () => {
    expect((await preview(world(), { sender: { id: 'token:x' }, operator: false })).refusal?.reason).toBe('sender-not-allowed');
  });

  it('allows an operator conversation and an agent of the issue', async () => {
    expect((await preview(world(), { sender: { id: 'conv-lead' }, operator: false })).refusal).toBeNull();
    expect((await preview(world(), { sender: issueSender, operator: false })).refusal).toBeNull();
  });

  it('refuses an agent of the issue that would write to a conversation', async () => {
    const w = world({ items: { sync: { claimedBy: 'conv-a' } }, conversations: { 'conv-a': { issueId: null } } });
    expect((await preview(w, { sender: issueSender, operator: false })).refusal?.reason).toBe('sender-not-allowed');
    expect((await preview(w)).refusal).toBeNull();
  });

  it('refuses the owner that would write to itself', async () => {
    const result = await preview(world(), { sender: { id: 'AGENT-pan-1', issue: 'PAN-1', role: 'work' }, operator: false });
    expect(result.refusal?.reason).toBe('self');
    expect(result.owner?.id).toBe(WORK);
  });
});

describe('previewFollowUp: the result', () => {
  const newer = { evaluationId: E2, finishedAt: '2026-12-02T10:00:00.000Z' };

  it.each<[string, Partial<World>, string, RegExp]>([
    ['acceptance is off', { enabled: false }, 'disabled', /off for this project/],
    ['the result is unknown', { receipts: [] }, 'unknown-result', new RegExp(E1)],
    ['the criterion passed since', { receipts: [receipt(), receipt({ ...newer, outcome: 'pass' })] }, 'not-failed', new RegExp(E2)],
    ['the result itself passed', { receipts: [receipt({ outcome: 'pass' })] }, 'not-failed', /did not fail/],
    ['the evaluator gave no answer', { receipts: [receipt({ outcome: 'unknown', reason: 'timeout' })] }, 'not-failed', /did not fail/],
    ['the head moved', { receipts: [receipt({ commit: OLD })] }, 'stale', /aaaaaaaa.*bbbbbbbb/],
    ['the scenario changed', { receipts: [receipt({ scenarioDigest: 'sha256:other' })] }, 'stale', /scenario/],
    ['a newer result failed too', { receipts: [receipt(), receipt({ ...newer })] }, 'superseded', new RegExp(E2)],
    ['the head is unknown', { head: null }, 'not-available', /head-unknown/],
    ['the plan is gone', { doc: null }, 'not-available', /no-plan/],
    ['the criterion left the plan', { doc: { plan: { items: [] } } as unknown as XBriefDocument }, 'not-available', /plan/],
  ])('refuses when %s', async (_name, overrides, reason, detail) => {
    const result = await preview(world(overrides));
    expect(result.refusal?.reason).toBe(reason);
    expect(result.refusal?.detail).toMatch(detail);
    expect(result.message).toBeNull();
  });
});

describe('composeFollowUpMessage', () => {
  const item = DOC.plan.items[0];
  const base = { number: 2, issueId: 'PAN-1', criterionTitle: 'Edits made offline arrive once', itemId: 'sync', item, receipt: receipt(), earlier: [1] };

  it('gives the owner the assignment, the values, the result and the answer command', () => {
    expect(composeFollowUpMessage(base)).toBe(`ACCEPTANCE FOLLOW-UP 2 for PAN-1: Edits made offline arrive once
Your item: sync "Sync queued edits"
Assignment: Send queued edits after the connection returns.
Files in scope: src/sync.ts, src/queue.ts
Scenario: offline-reconnect. Expected: queued edits are sent once after reconnect
Failed checks:
- edits sent: expected 3 edits, each once, observed 6 edits, each twice
Result: ${E1} at commit ${HEAD}
Earlier follow-ups for this criterion: 1
Fix only this criterion and commit on your branch. Do not edit the plan and do not reopen other items.
Then answer: pan acceptance answer PAN-1 2 --file <path> [--status done|blocked|failed]
Your answer does not pass the check. A new evaluation of the new commit does.`);
  });

  it('says what is not recorded, and prints the reason when no check was observed', () => {
    const text = composeFollowUpMessage({
      ...base, number: 1, earlier: [], item: { id: 'sync', title: 'Sync', status: 'pending' },
      receipt: receipt({ scenario: null, observations: [], reason: 'assertion-failed', detail: 'exit code 1' }),
    });
    expect(text).toContain('Assignment: none recorded');
    expect(text).toContain('Files in scope: none recorded');
    expect(text).toContain('Expected: none recorded');
    expect(text).toContain('Failed checks:\n- assertion-failed: exit code 1\n');
    expect(text).toContain('Earlier follow-ups for this criterion: none');
  });

  it('caps each value at 2,000 characters', () => {
    const text = composeFollowUpMessage({
      ...base, receipt: receipt({ observations: [{ name: 'n', expected: 'e'.repeat(5000), actual: 'a'.repeat(5000), passed: false }] }),
    });
    expect(text.match(/e{100,}/)?.[0]).toHaveLength(1999);
    expect(text.match(/a{100,}/)?.[0]).toHaveLength(1999);
  });
});

describe('sendFollowUp', () => {
  const lead: PromptSender = { id: 'conv-lead' };
  const REPLAY = '33333333-3333-4333-8333-333333333333';
  const delivered = { delivered: true, queuedToMail: false };
  const send = (w: World, messageAgent: FollowUpDeps['messageAgent'], input: Partial<FollowUpSendInput> = {}) =>
    sendFollowUp({ ...INPUT, target: WORK, after: 0, ...input }, { ...deps(w), messageAgent });
  const stored = () => listFollowUps('proj', 'PAN-1');
  /** The criterion fails again at a new commit. */
  const failsAgain = () => world({
    head: OLD,
    receipts: [receipt(), receipt({ evaluationId: E2, commit: OLD, finishedAt: '2026-12-02T10:00:00.000Z' })],
  });

  it('records the follow-up before it delivers, then the outcome', async () => {
    const messageAgent = vi.fn(async () => {
      expect(await stored()).toMatchObject([{ record: { number: 1 }, outcome: null }]);
      return delivered;
    });
    const result = await send(world(), messageAgent, { sender: lead, operator: false });
    expect(result).toMatchObject({ status: 'sent', followUp: { outcome: { state: 'delivered', reason: null } } });
    const [followUp] = await stored();
    expect(followUp?.record).toMatchObject({
      number: 1, issueId: 'PAN-1', evaluationId: E1, commit: HEAD, target: WORK, sentBy: 'conv-lead', scenarioDigest: 'sha256:s',
      criterion: { itemId: 'sync', subItemId: 'sync.ac1' }, observations: receipt().observations,
    });
    expect(messageAgent).toHaveBeenCalledExactlyOnceWith(WORK, followUp?.record.message, 'acceptance-follow-up', {
      sender: lead, dedupKey: 'acceptance-follow-up:proj:PAN-1:1',
    });
  });

  it('delivers once for two sends at the same time, and never for a later one with the same number', async () => {
    let finish = (): void => undefined;
    const waiting = new Promise<void>((resolve) => { finish = resolve; });
    const messageAgent = vi.fn(async () => { await waiting; return delivered; });
    const first = send(world(), messageAgent);
    const second = send(world(), messageAgent);
    // The loser answers while the winner still delivers.
    const early = await Promise.race([first, second]);
    expect(early).toMatchObject({ status: 'refused', reason: 'in-flight' });
    finish();
    const results = await Promise.all([first, second]);
    expect(results.map((r) => r.status).sort()).toEqual(['refused', 'sent']);

    expect(await send(world(), messageAgent)).toMatchObject({ status: 'existing', followUp: { record: { number: 1 } } });
    expect(messageAgent).toHaveBeenCalledTimes(1);
    expect(await stored()).toHaveLength(1);
  });

  it('gives back the first follow-up for a replay of the same failure', async () => {
    const messageAgent = vi.fn(async () => delivered);
    await send(world(), messageAgent);
    const replayed = world({ receipts: [receipt(), receipt({ evaluationId: REPLAY, replayOf: E1, finishedAt: '2026-12-03T10:00:00.000Z' })] });
    expect(await send(replayed, messageAgent, { evaluationId: REPLAY })).toMatchObject({ status: 'existing', followUp: { record: { evaluationId: E1 } } });
    expect(messageAgent).toHaveBeenCalledTimes(1);
  });

  it('refuses an old number when another failure was sent since', async () => {
    const messageAgent = vi.fn(async () => delivered);
    await send(world(), messageAgent);
    expect(await send(failsAgain(), messageAgent, { evaluationId: E2, after: 0 })).toMatchObject({ status: 'refused', reason: 'changed' });
  });

  it.each<[string, () => Promise<MessageDeliveryOutcome>, FollowUpOutcome['state'] | null, string | null]>([
    ['queued mail', async () => ({ delivered: false, queuedToMail: true, reason: 'agent is paused' }), 'queued', 'agent is paused'],
    ['a refused sender', async () => ({ delivered: false, queuedToMail: false, reason: 'r', senderRefusal: 'not your worker' }), 'not-sent', 'not your worker'],
    ['no delivery', async () => ({ delivered: false, queuedToMail: false, reason: 'pane is blocked' }), 'not-sent', 'pane is blocked'],
    ['an agent that cannot be reached', async () => { throw new Error('no such pane'); }, 'not-sent', 'no such pane'],
    ['an ambiguous delivery', async () => { throw Object.assign(new Error('lost'), { name: 'AmbiguousKeyedDeliveryError' }); }, null, null],
  ])('stores the outcome of %s', async (_name, messageAgent, state, reason) => {
    const result = await send(world(), messageAgent);
    expect(result.status).toBe('sent');
    const [followUp] = await stored();
    expect(followUp?.outcome?.state ?? null).toBe(state);
    expect(followUp?.outcome?.reason ?? null).toBe(reason);
  });

  const noKeys = () => new Error('transport codex cannot enforce a dedup key');

  it('sends once more without a key when the transport takes none', async () => {
    const messageAgent = vi.fn<FollowUpDeps['messageAgent']>().mockRejectedValueOnce(noKeys()).mockResolvedValueOnce(delivered);
    expect(await send(world(), messageAgent)).toMatchObject({ followUp: { outcome: { state: 'delivered' } } });
    expect(messageAgent.mock.calls[1]?.[3]).toEqual({ sender: OPERATOR });
  });

  it('does not know the outcome when the call without a key throws', async () => {
    const messageAgent = vi.fn<FollowUpDeps['messageAgent']>().mockRejectedValueOnce(noKeys()).mockRejectedValueOnce(new Error('timeout'));
    expect(await send(world(), messageAgent)).toMatchObject({ status: 'sent', followUp: { outcome: null } });
  });

  it('lets anyone who may send try again after not-sent', async () => {
    const messageAgent = vi.fn<FollowUpDeps['messageAgent']>().mockRejectedValueOnce(new Error('no such pane')).mockResolvedValueOnce(delivered);
    await send(world(), messageAgent, { sender: lead, operator: false });
    expect(await send(world(), messageAgent, { sender: lead, operator: false, after: 1 })).toMatchObject({ status: 'sent', followUp: { record: { number: 2 } } });
  });

  it('stops an agent, and not the operator, after an unknown delivery', async () => {
    const messageAgent = vi.fn<FollowUpDeps['messageAgent']>()
      .mockRejectedValueOnce(Object.assign(new Error('lost'), { name: 'AmbiguousKeyedDeliveryError' })).mockResolvedValue(delivered);
    await send(world(), messageAgent);
    const sender: PromptSender = { id: 'agent-pan-1-lead', issue: 'PAN-1', role: 'work' };
    expect(await send(world(), messageAgent, { sender, operator: false, after: 1 })).toMatchObject({ status: 'refused', reason: 'repeat-stopped' });
    expect(messageAgent).toHaveBeenCalledTimes(1);
    expect(await send(world(), messageAgent, { after: 1 })).toMatchObject({ status: 'sent', followUp: { record: { number: 2 } } });
  });

  it('shows both attempts when the criterion fails again, and only the operator sends the next one', async () => {
    const messageAgent = vi.fn(async () => delivered);
    await send(world(), messageAgent);
    const again = { evaluationId: E2, after: 1 };
    const seen = await preview(failsAgain(), { evaluationId: E2, sender: lead, operator: false });
    expect(seen.series.map((f) => f.record.number)).toEqual([1]);
    expect(seen.refusal?.reason).toBe('repeat-stopped');
    expect((await preview(failsAgain(), { evaluationId: E2 })).refusal).toBeNull();

    expect(await send(failsAgain(), messageAgent, { ...again, sender: lead, operator: false })).toMatchObject({ status: 'refused', reason: 'repeat-stopped' });
    expect(await send(failsAgain(), messageAgent, again)).toMatchObject({ status: 'sent' });
    expect((await stored()).map((f) => [f.record.number, f.record.commit])).toEqual([[1, HEAD], [2, OLD]]);
    expect((await stored())[1]?.record.message).toContain('Earlier follow-ups for this criterion: 1\n');
  });

  it('gives two checks that fail at the same time their own numbers, also in the messages', async () => {
    const [item] = DOC.plan.items;
    const second = { ...item!.items![0]!, id: 'sync.ac2', title: 'Edits keep their order' };
    const doc = { plan: { items: [{ ...item, items: [...item!.items!, second] }] } } as unknown as XBriefDocument;
    const w = world({ doc, receipts: [receipt(), receipt({ evaluationId: E2, criterion: { itemId: 'sync', subItemId: 'sync.ac2' } })] });
    const messageAgent = vi.fn(async () => delivered);
    const results = await Promise.all([send(w, messageAgent), send(w, messageAgent, { evaluationId: E2 })]);
    expect(results.map((r) => r.status)).toEqual(['sent', 'sent']);
    const records = (await stored()).map((f) => f.record);
    expect(records.map((r) => r.number)).toEqual([1, 2]);
    for (const record of records) expect(record.message).toContain(`ACCEPTANCE FOLLOW-UP ${record.number} for PAN-1`);
    expect(new Set(records.map((r) => r.criterion.subItemId))).toEqual(new Set(['sync.ac1', 'sync.ac2']));
  });

  it('leaves the approved plan and the continue file as they were', async () => {
    const project = join(home, 'project');
    const workspace = join(project, 'workspaces', 'feature-pan-1');
    const spec = join(workspace, '.pan', 'specs', '2026-12-01-PAN-1-sync.xbrief.json');
    const continueFile = join(workspace, '.pan', 'continues', 'PAN-1.xbrief.json');
    await mkdir(join(workspace, '.pan', 'specs'), { recursive: true });
    await mkdir(join(workspace, '.pan', 'continues'), { recursive: true });
    await writeFile(spec, JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { id: 'pan-1', title: 'Sync', status: 'running', edges: [], ...DOC.plan } }));
    await writeFile(continueFile, JSON.stringify({ version: '1', issueId: 'PAN-1', items: { sync: { status: 'completed', claimedBy: WORK } } }));
    const before = await Promise.all([spec, continueFile].map((path) => readFile(path)));

    const { readIssuePlan: _fake, ...real } = deps(world());
    const result = await sendFollowUp({ ...INPUT, target: WORK, after: 0 }, {
      ...real,
      project: () => ({ path: project, config: { name: 'proj', path: project, verification: { acceptance: { enabled: true } } } as ProjectConfig }),
      messageAgent: async () => delivered,
    });
    expect(result.status).toBe('sent');
    expect(await Promise.all([spec, continueFile].map((path) => readFile(path)))).toEqual(before);
    expect((await readdir(join(workspace, '.pan'), { recursive: true })).sort()).toHaveLength(4);
  });

  it.each<[string, Partial<FollowUpSendInput>, string]>([
    ['a sender of another issue', { sender: { id: 'agent-pan-2', issue: 'PAN-2', role: 'work' }, operator: false }, 'sender-not-allowed'],
    ['the target itself', { sender: { id: WORK, issue: 'PAN-1', role: 'work' }, operator: false }, 'self'],
    ['an issue agent that names a conversation', { sender: { id: 'agent-pan-1-lead', issue: 'PAN-1', role: 'work' }, operator: false, target: 'conv-a' }, 'sender-not-allowed'],
  ])('refuses %s before it gives back a stored follow-up', async (_name, input, reason) => {
    const messageAgent = vi.fn(async () => delivered);
    await send(world(), messageAgent);
    const result = await send(world(), messageAgent, input);
    expect(result).toMatchObject({ status: 'refused', reason });
    expect(result).not.toHaveProperty('followUp');
    expect(messageAgent).toHaveBeenCalledTimes(1);
    expect(await stored()).toHaveLength(1);
  });

  it('records nothing for a target that cannot be reached or a result that is no current failure', async () => {
    const messageAgent = vi.fn(async () => delivered);
    expect(await send(world({ agents: [agent({ paused: true })] }), messageAgent)).toMatchObject({ status: 'refused', reason: 'on-hold' });
    expect(await send(world({ receipts: [receipt({ commit: OLD })] }), messageAgent)).toMatchObject({ status: 'refused', reason: 'stale' });
    expect(await send(world({ receipts: [] }), messageAgent)).toMatchObject({ status: 'refused', reason: 'unknown-result' });
    expect(messageAgent).not.toHaveBeenCalled();
    expect(await stored()).toEqual([]);
  });
});

describe('answerFollowUp', () => {
  const answer = (input: Partial<Parameters<typeof answerFollowUp>[0]> = {}, w = world()) =>
    answerFollowUp({ projectKey: 'proj', issueId: 'pan-1', number: 1, from: WORK, status: 'done', body: 'Fixed the queue.', ...input }, deps(w));
  const answers = async () => (await listFollowUps('proj', 'PAN-1'))[0]?.answers;

  beforeEach(async () => {
    await sendFollowUp({ ...INPUT, target: WORK, after: 0 }, { ...deps(world()), messageAgent: async () => ({ delivered: true, queuedToMail: false }) });
  });

  it('stores numbered answers with the current commit', async () => {
    expect(await answer({ from: 'Agent-PAN-1' })).toEqual({ status: 'recorded', seq: 1 });
    expect(await answer({ from: null, status: 'blocked', body: 'Needs a key.' }, world({ head: null }))).toEqual({ status: 'recorded', seq: 2 });
    expect(await answers()).toMatchObject([
      { seq: 1, status: 'done', body: 'Fixed the queue.', from: 'Agent-PAN-1', commit: HEAD },
      { seq: 2, status: 'blocked', body: 'Needs a key.', from: 'operator', commit: null },
    ]);
  });

  it.each<[string, Parameters<typeof answer>[0], string]>([
    ['another agent', { from: 'agent-pan-1-review' }, 'not-target'],
    ['an unknown number', { number: 7 }, 'unknown-follow-up'],
    ['an empty body', { body: ' \n' }, 'empty'],
    ['a body over 64 KiB', { body: 'é'.repeat(32 * 1024 + 1) }, 'too-large'],
  ])('refuses %s and stores nothing', async (_name, input, reason) => {
    expect(await answer(input)).toMatchObject({ status: 'refused', reason });
    expect(await answers()).toEqual([]);
  });

  it('takes a body of exactly 64 KiB', async () => {
    expect(await answer({ body: 'x'.repeat(64 * 1024) })).toMatchObject({ status: 'recorded' });
  });

  it('leaves the criterion failed until a new evaluation passes at the head', async () => {
    await answer();
    const status = async (w: World) => {
      const { readIssuePlan: _plan, ...view } = deps(w);
      const issue = await buildIssueAcceptanceView('proj', '/projects/proj', 'PAN-1', { ...view, readPlan: async () => w.doc });
      return issue.status === 'ready' ? issue.criteria[0]?.status : issue.reason;
    };
    expect(await status(world())).toBe('failed');
    expect(await status(world({ receipts: [receipt(), receipt({ evaluationId: E2, outcome: 'pass', finishedAt: '2026-12-02T10:00:00.000Z' })] }))).toBe('passed');
  });
});
