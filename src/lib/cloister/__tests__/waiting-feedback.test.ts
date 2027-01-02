/**
 * PAN-8472: feedback that waits for memory is delivered by a patrol, at most one
 * attempt each time, and not once the pipeline or the pull request overtook it.
 * The journals are real, in temporary workspaces.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: () => undefined }));

import { recordFeedbackWaiting } from '../feedback-delivery-record.js';
import { appendPipelineEntry, readPipelineJournal, type PipelineJournalEntry } from '../pipeline-journal.js';
import { __resetWaitingFeedbackForTests, deliverWaitingFeedback, type WaitingFeedbackDeps } from '../waiting-feedback.js';

const HEAD = 'abcdef1234';
const AGENT = { agentId: 'agent-pan-1' };
const WAITS = { waitsForMemory: true, reason: 'too little memory' } as const;
const openPr = { exists: true, draft: false, merged: false, closed: false, approved: false, headSha: HEAD, number: 7, checks: 'red' as const };

let workspaces: Map<string, string>;

function workspaceOf(issueId: string): string {
  let path = workspaces.get(issueId);
  if (!path) {
    path = mkdtempSync(join(tmpdir(), 'waiting-feedback-'));
    workspaces.set(issueId, path);
  }
  return path;
}

function journal(issueId: string, type: PipelineJournalEntry['type'], data: Record<string, unknown> = {}): void {
  appendPipelineEntry(workspaceOf(issueId), { type, issueId, data });
  vi.advanceTimersByTime(1000);
}

function wait(issueId: string, kind: 'review' | 'verification' = 'review', details: Record<string, unknown> = {}): void {
  recordFeedbackWaiting(workspaceOf(issueId), {
    issueId, kind, dedupKey: `${kind}:${issueId.toLowerCase()}:1`, message: `Message for ${issueId}`,
    reason: 'too little memory', source: 'review-verdict-feedback', details: { feedbackPath: '/f.md', ...details },
  });
  vi.advanceTimersByTime(1000);
}

const entriesOf = (issueId: string, type: PipelineJournalEntry['type']) =>
  readPipelineJournal(workspaceOf(issueId)).filter((entry) => entry.type === type);

function makeDeps(overrides: Partial<WaitingFeedbackDeps> = {}) {
  const deps = {
    listWorkspaces: () => [...workspaces].map(([issueId, path]) => ({ issueId, path })),
    isResting: () => false,
    hasOneRepository: async () => true,
    readPr: vi.fn<WaitingFeedbackDeps['readPr']>(async () => openPr),
    resolveTarget: vi.fn<WaitingFeedbackDeps['resolveTarget']>(async () => AGENT),
    deliver: vi.fn<WaitingFeedbackDeps['deliver']>(async () => ({ delivered: true, queuedToMail: false })),
    ...overrides,
  };
  return deps;
}

const patrol = (deps: ReturnType<typeof makeDeps>) => deliverWaitingFeedback(undefined, deps);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-01-02T12:00:00Z'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  workspaces = new Map();
  __resetWaitingFeedbackForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const path of workspaces.values()) rmSync(path, { recursive: true, force: true });
});

describe('deliverWaitingFeedback', () => {
  it('sends the stored message under the stored key and journals the delivery (ac2)', async () => {
    journal('PAN-1', 'review.verdict', { verdict: 'CHANGES_REQUESTED', headSha: HEAD });
    wait('PAN-1', 'review', { repeatedBlockers: ['It counts too much'] });
    const deps = makeDeps();

    expect(await patrol(deps)).toEqual(["deliverWaitingFeedback: delivered PAN-1's review feedback to agent-pan-1"]);

    expect(deps.deliver).toHaveBeenCalledExactlyOnceWith('agent-pan-1', 'Message for PAN-1', 'review:pan-1:1', 'review-verdict');
    expect(entriesOf('PAN-1', 'feedback.delivered')).toEqual([expect.objectContaining({
      source: 'review-verdict-feedback',
      data: { kind: 'review', dedupKey: 'review:pan-1:1', agentId: 'agent-pan-1', feedbackPath: '/f.md', repeatedBlockers: ['It counts too much'] },
    })]);
    expect(await patrol(deps)).toEqual([]);
    expect(deps.deliver).toHaveBeenCalledOnce();
  });

  it('delivers one message in a patrol, the older one first (ac3)', async () => {
    wait('PAN-2');
    wait('PAN-1');
    const deps = makeDeps();

    await patrol(deps);
    expect(deps.deliver.mock.calls.map(([, message]) => message)).toEqual(['Message for PAN-2']);
    await patrol(deps);
    expect(deps.deliver.mock.calls.map(([, message]) => message)).toEqual(['Message for PAN-2', 'Message for PAN-1']);
  });

  it('delivers nothing while memory stays low, and says so once (ac3)', async () => {
    wait('PAN-1');
    const deps = makeDeps({ resolveTarget: vi.fn(async () => WAITS) });

    expect(await patrol(deps)).toEqual(["deliverWaitingFeedback: PAN-1's review feedback waits until memory is free"]);
    expect(await patrol(deps)).toEqual([]);
    expect(await patrol(deps)).toEqual([]);

    expect(deps.resolveTarget).toHaveBeenCalledTimes(3);
    expect(deps.deliver).not.toHaveBeenCalled();
    expect(entriesOf('PAN-1', 'feedback.undelivered')).toEqual([]);
  });

  it('goes on to the next issue while the oldest one waits', async () => {
    wait('PAN-1');
    wait('PAN-2');
    const deps = makeDeps({ resolveTarget: vi.fn(async (issueId: string) => issueId === 'PAN-1' ? WAITS : { agentId: 'agent-pan-2' }) });

    await patrol(deps);

    expect(deps.deliver).toHaveBeenCalledExactlyOnceWith('agent-pan-2', 'Message for PAN-2', 'review:pan-2:1', 'review-verdict');
  });

  it.each<[string, Partial<typeof openPr>]>([
    ['merged', { merged: true }],
    ['closed', { closed: true }],
    ['at a newer commit', { headSha: '9999999999' }],
  ])('sends nothing once the pull request is %s (ac4)', async (_label, change) => {
    journal('PAN-1', 'review.verdict', { headSha: HEAD });
    wait('PAN-1');
    const deps = makeDeps({ readPr: vi.fn(async () => ({ ...openPr, ...change })) });

    expect(await patrol(deps)).toEqual([]);
    expect(deps.resolveTarget).not.toHaveBeenCalled();
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('still sends to a draft pull request (ac4)', async () => {
    wait('PAN-1');
    const deps = makeDeps({ readPr: vi.fn(async () => ({ ...openPr, draft: true })) });

    await patrol(deps);

    expect(deps.deliver).toHaveBeenCalledOnce();
  });

  it('keeps advice on an approved pull request past the approval', async () => {
    wait('PAN-1', 'review', { stage: 'approved' });
    const deps = makeDeps({ readPr: vi.fn(async () => ({ ...openPr, approved: true })) });

    await patrol(deps);

    expect(deps.deliver).toHaveBeenCalledOnce();
  });

  it.each<[PipelineJournalEntry['type'], Record<string, unknown>]>([
    ['verification.started', {}],
    ['review.requested', {}],
    ['merge.completed', {}],
    ['feedback.undelivered', { kind: 'review', reason: 'no agent' }],
    ['feedback.delivered', { kind: 'review' }],
  ])('sends nothing after a later %s entry (ac4)', async (type, data) => {
    wait('PAN-1');
    journal('PAN-1', type, data);
    const deps = makeDeps();

    expect(await patrol(deps)).toEqual([]);
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('journals a delivered conflict message as the repair the conflict patrol counts', async () => {
    recordFeedbackWaiting(workspaceOf('PAN-1'), {
      issueId: 'PAN-1', kind: 'conflict', dedupKey: 'conflict-repair:pan-1:abcdef12', message: 'Message for PAN-1',
      reason: 'too little memory', source: 'merge-conflict-feedback', details: { head: 'abcdef12', conflictPaths: [] },
    });
    const deps = makeDeps();

    await patrol(deps);
    await patrol(deps);

    expect(deps.deliver).toHaveBeenCalledExactlyOnceWith('agent-pan-1', 'Message for PAN-1', 'conflict-repair:pan-1:abcdef12', 'conflict-repair');
    expect(entriesOf('PAN-1', 'feedback.delivered')).toEqual([]);
    expect(entriesOf('PAN-1', 'conflict.repair-requested')).toEqual([expect.objectContaining({
      data: { head: 'abcdef12', conflictPaths: [], agentId: 'agent-pan-1' },
    })]);
  });

  it('counts a conflict message that went to the agent’s mail as sent', async () => {
    recordFeedbackWaiting(workspaceOf('PAN-1'), {
      issueId: 'PAN-1', kind: 'conflict', dedupKey: 'k', message: 'Message for PAN-1', reason: 'too little memory',
      source: 'conflict-repair', details: { head: 'abcdef12' },
    });
    const deps = makeDeps({ deliver: vi.fn<WaitingFeedbackDeps['deliver']>(async () => ({ delivered: false, queuedToMail: true })) });

    await patrol(deps);

    expect(entriesOf('PAN-1', 'conflict.repair-requested')).toHaveLength(1);
    expect(entriesOf('PAN-1', 'feedback.undelivered')).toEqual([]);
  });

  it('sends no waiting conflict message once another path sent one', async () => {
    recordFeedbackWaiting(workspaceOf('PAN-1'), {
      issueId: 'PAN-1', kind: 'conflict', dedupKey: 'k', message: 'Message for PAN-1', reason: 'too little memory', source: 'merge-conflict-feedback',
    });
    journal('PAN-1', 'conflict.repair-requested', { head: 'abcdef12' });
    const deps = makeDeps();

    expect(await patrol(deps)).toEqual([]);
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('keeps the verification stuck pause when it asks for the agent of a verification message', async () => {
    wait('PAN-1', 'verification');
    const deps = makeDeps({ resolveTarget: vi.fn(async () => WAITS) });

    await patrol(deps);

    const { keepPause } = deps.resolveTarget.mock.calls[0]![1];
    expect(keepPause?.('needs-you: verification stuck after 3/3 attempts (test)')).toBe(true);
    expect(keepPause?.('needs-you: something else')).toBe(false);
  });

  it.each<[string, Partial<WaitingFeedbackDeps>, string]>([
    ['no agent can be reached', { resolveTarget: async () => ({ needsYou: true, reason: 'operator paused' }) }, 'operator paused'],
    ['the message is not accepted', { deliver: async () => ({ delivered: false, queuedToMail: false, reason: 'dead pane' }) }, 'Feedback delivery to agent-pan-1 failed: dead pane'],
    ['the delivery throws', { deliver: async () => { throw new Error('socket closed'); } }, 'Feedback delivery failed: socket closed'],
  ])('reports the feedback as undelivered when %s, and ends there', async (_label, overrides, reason) => {
    wait('PAN-1');
    wait('PAN-2');

    await patrol(makeDeps(overrides));

    expect(entriesOf('PAN-1', 'feedback.undelivered')).toEqual([expect.objectContaining({
      data: { kind: 'review', dedupKey: 'review:pan-1:1', reason, feedbackPath: '/f.md' },
    })]);
    expect(entriesOf('PAN-2', 'feedback.undelivered')).toEqual([]);
  });
});
