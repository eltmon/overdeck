import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentState } from '../../agents/agent-state-read.js';
import type { ProjectConfig } from '../../projects.js';
import type { PromptSender } from '../../terminal-backends/types.js';
import type { ContinueItemsMap } from '../../xbrief/continue-state.js';
import type { XBriefDocument } from '../../xbrief/types.js';
import type { AcceptanceReceipt } from '../factory-receipts.js';
import {
  composeFollowUpMessage,
  previewFollowUp,
  type FollowUpDeps,
  type FollowUpPreviewInput,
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
