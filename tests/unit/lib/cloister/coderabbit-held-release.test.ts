import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { codeRabbitDedupKey, relayCodeRabbitReview } from '../../../../src/lib/cloister/coderabbit-feedback.js';
import {
  heldCodeRabbitReviews, releaseHeldCodeRabbitFeedback, releaseHeldCodeRabbitReviews,
} from '../../../../src/lib/cloister/coderabbit-held-release.js';
import { holdApprovalForCodeRabbit } from '../../../../src/lib/cloister/coderabbit-verdict-hold.js';
import { appendPipelineEntry, pipelineJournalPath, readPipelineJournal } from '../../../../src/lib/cloister/pipeline-journal.js';

const issueId = 'PAN-1';
const event = { issueId, repo: 'eltmon/overdeck', prNumber: 6450, reviewId: 100, headRef: 'feature/pan-1' };
const threads = [1, 2, 3].map(id => ({ id, title: `Finding ${id}` }));
let workspace: string;

beforeEach(() => {
  vi.useFakeTimers();
  workspace = mkdtempSync(join(tmpdir(), 'held-release-'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

function setup() {
  return {
    workspacePathFor: () => workspace,
    listWorkspaces: () => [{ path: workspace, issueId }],
    approvedAtHead: vi.fn(async (): Promise<boolean | undefined> => false),
    fetchThreads: async () => threads,
    writeFeedback: vi.fn(async () => ({ success: true, filePath: join(workspace, 'feedback.md') })),
    resolveTarget: vi.fn(async () => ({ agentId: 'agent-pan-1' })),
    surfaceNeedsYou: vi.fn(async () => {}),
    deliver: vi.fn(async () => ({ delivered: true })),
    log: vi.fn(),
  };
}

async function hold(deps: ReturnType<typeof setup>) {
  appendPipelineEntry(workspace, { issueId, type: 'verification.started' });
  await expect(relayCodeRabbitReview(event, deps)).resolves.toEqual({ kind: 'held', threads: 3 });
  expect(deps.deliver).not.toHaveBeenCalled();
}

describe('held CodeRabbit feedback', () => {
  it('#6450 holds through verification and releases as rework once after failure', async () => {
    const deps = setup();
    await hold(deps);
    expect(await releaseHeldCodeRabbitFeedback(Date.now(), deps)).toEqual([]);
    appendPipelineEntry(workspace, { issueId, type: 'verification.failed' });
    expect(await releaseHeldCodeRabbitFeedback(Date.now(), deps)).toEqual([
      'releaseHeldCodeRabbitFeedback: PAN-1: released 1 CodeRabbit review(s)',
    ]);
    const key = codeRabbitDedupKey(issueId, 100);
    expect(deps.deliver).toHaveBeenCalledWith('agent-pan-1', expect.stringContaining('3 inline'), key, 'rework');
    expect(readPipelineJournal(workspace).at(-1)).toMatchObject({
      type: 'feedback.delivered', data: { dedupKey: key, stage: 'rework', threads },
    });
    expect(await releaseHeldCodeRabbitFeedback(Date.now(), deps)).toEqual([]);
    expect(deps.deliver).toHaveBeenCalledTimes(1);
  });

  it('#6457 uses reply-only delivery on an approved head even after verification passed', async () => {
    const deps = setup();
    appendPipelineEntry(workspace, { issueId, type: 'verification.passed' });
    deps.approvedAtHead.mockResolvedValue(true);
    await relayCodeRabbitReview({ ...event, prNumber: 6457 }, { ...deps, fetchThreads: async () => threads.slice(0, 1) });
    expect(deps.deliver).toHaveBeenCalledWith('agent-pan-1', expect.stringContaining('Do not push'), expect.any(String), 'approved');
    expect(readPipelineJournal(workspace).at(-1)?.data).toMatchObject({ prNumber: 6457, stage: 'approved' });
  });

  it('#6463 waits, shows seven unseen threads once, then permits the verdict', async () => {
    appendPipelineEntry(workspace, { issueId, type: 'verification.passed' });
    const input = { workspacePath: workspace, runId: 'review', repo: event.repo, prNumber: 6463, headSha: 'a'.repeat(40) };
    const dir = join(workspace, '.pan', 'review', input.runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'context.json'), JSON.stringify({ generatedAt: new Date().toISOString() }));
    let status = 'pending';
    const deps = {
      sleep: async (ms: number) => { vi.advanceTimersByTime(ms); },
      gh: async (args: string[]) => args.join(' ').includes('/status')
        ? JSON.stringify({ state: status, description: 'Review completed' })
        : Array.from({ length: 7 }, (_, id) => JSON.stringify({ id, body: `Finding ${id}` })).join('\n'),
    };
    expect(await holdApprovalForCodeRabbit(input, deps)).toMatchObject({ hold: true, kind: 'waiting' });
    status = 'success';
    expect(await holdApprovalForCodeRabbit(input, deps)).toMatchObject({
      hold: true, kind: 'findings', message: expect.stringContaining('7 finding'),
    });
    expect(await holdApprovalForCodeRabbit(input, deps)).toMatchObject({ hold: false, reason: 'no-new-findings' });
    expect(readPipelineJournal(workspace)).toHaveLength(1);
  });

  it('leaves merged holds to the follow-up filer', async () => {
    const deps = setup();
    await hold(deps);
    appendPipelineEntry(workspace, { issueId, type: 'merge.completed' });
    vi.advanceTimersByTime(60 * 60_000);
    expect(await releaseHeldCodeRabbitFeedback(Date.now(), deps)).toEqual([]);
    expect(await releaseHeldCodeRabbitReviews(issueId, workspace, { stage: 'rework' }, deps)).toBe(0);
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it.each(['review.verdict', 'feedback.delivered'] as const)('allows two minutes after %s before approved delivery', async type => {
    const deps = setup();
    await hold(deps);
    appendPipelineEntry(workspace, { issueId, type: 'review.verdict' });
    if (type === 'feedback.delivered') appendPipelineEntry(workspace, { issueId, type });
    deps.approvedAtHead.mockResolvedValue(true);
    vi.advanceTimersByTime(119_000);
    expect(await releaseHeldCodeRabbitFeedback(Date.now(), deps)).toEqual([]);
    expect(deps.deliver).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    await releaseHeldCodeRabbitFeedback(Date.now(), deps);
    expect(deps.deliver).toHaveBeenCalledWith('agent-pan-1', expect.stringContaining('Do not push'), expect.any(String), 'approved');
  });

  it('reports the review link and no-push instructions if the journal silently rejects an append', async () => {
    const deps = setup();
    appendPipelineEntry(workspace, { issueId, type: 'verification.passed' });
    const path = pipelineJournalPath(workspace);
    chmodSync(path, 0o400);
    try {
      await expect(relayCodeRabbitReview(event, deps)).resolves.toMatchObject({ kind: 'needs-you', threads: 3 });
    } finally {
      chmodSync(path, 0o600);
    }
    expect(heldCodeRabbitReviews(readPipelineJournal(workspace))).toHaveLength(0);
    expect(deps.surfaceNeedsYou).toHaveBeenCalledWith(issueId, expect.stringContaining('Do not push'),
      expect.objectContaining({ threads, reviewUrl: expect.stringContaining('pullrequestreview-100') }));
    expect(deps.resolveTarget).not.toHaveBeenCalled();
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('holds when verification starts during the approval lookup', async () => {
    const deps = setup();
    appendPipelineEntry(workspace, { issueId, type: 'verification.failed' });
    deps.approvedAtHead.mockImplementationOnce(async () => {
      appendPipelineEntry(workspace, { issueId, type: 'verification.started' });
      return false;
    });
    await expect(relayCodeRabbitReview(event, deps)).resolves.toEqual({ kind: 'held', threads: 3 });
    expect(readPipelineJournal(workspace).map(e => e.type)).toEqual(['verification.failed', 'verification.started', 'feedback.held']);
    expect(deps.resolveTarget).not.toHaveBeenCalled();
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('stops before messaging if a new review begins during target selection', async () => {
    const deps = setup();
    deps.resolveTarget.mockImplementationOnce(async () => {
      appendPipelineEntry(workspace, { issueId, type: 'review.requested' });
      return { agentId: 'agent-pan-1' };
    });
    await expect(relayCodeRabbitReview(event, deps)).resolves.toEqual({ kind: 'held', threads: 3 });
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('does not act on a stale negative lookup when an approval arrives during the read', async () => {
    const deps = setup();
    deps.approvedAtHead.mockImplementationOnce(async () => {
      appendPipelineEntry(workspace, { issueId, type: 'review.verdict', data: { verdict: 'APPROVED', headSha: 'abcdef1' } });
      return false;
    });
    await relayCodeRabbitReview({ ...event, headSha: 'abcdef123' }, deps);
    expect(deps.deliver).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), 'rework');
    expect(readPipelineJournal(workspace).at(-1)?.type).toBe('feedback.held');
  });

  it('keeps an unknown approval held past 45 minutes, then releases as approved once confirmed', async () => {
    const deps = setup();
    await hold(deps);
    appendPipelineEntry(workspace, { issueId, type: 'review.verdict', data: { verdict: 'APPROVED', headSha: 'aaaaaaa' } });
    deps.approvedAtHead.mockResolvedValue(undefined);
    vi.advanceTimersByTime(46 * 60_000);
    expect(await releaseHeldCodeRabbitFeedback(Date.now(), deps)).toEqual([]);
    expect(deps.resolveTarget).not.toHaveBeenCalled();
    expect(deps.deliver).not.toHaveBeenCalled();
    deps.approvedAtHead.mockResolvedValue(true);
    expect(await releaseHeldCodeRabbitFeedback(Date.now(), deps)).toHaveLength(1);
    expect(deps.deliver).toHaveBeenCalledWith('agent-pan-1', expect.stringContaining('Do not push'), expect.any(String), 'approved');
  });

  it('keeps a delayed quick review active across unrelated feedback until a terminal outcome', async () => {
    const deps = setup();
    appendPipelineEntry(workspace, { issueId, type: 'verification.passed' });
    await relayCodeRabbitReview(event, deps);
    vi.advanceTimersByTime(10 * 60_000);
    appendPipelineEntry(workspace, { issueId, type: 'feedback.delivered', data: { kind: 'uat' } });
    vi.advanceTimersByTime(36 * 60_000);
    expect(await releaseHeldCodeRabbitFeedback(Date.now(), deps)).toEqual([]);
    await expect(relayCodeRabbitReview({ ...event, reviewId: 101 }, deps)).resolves.toMatchObject({ kind: 'held' });
    expect(deps.resolveTarget).not.toHaveBeenCalled();
    appendPipelineEntry(workspace, { issueId, type: 'review.verdict', data: { verdict: 'CHANGES_REQUESTED' } });
    vi.advanceTimersByTime(121_000);
    await releaseHeldCodeRabbitFeedback(Date.now(), deps);
    expect(deps.deliver).toHaveBeenCalledTimes(2);
  });

  it('does not let a rejection release feedback into a newer run', async () => {
    const deps = setup();
    await hold(deps);
    appendPipelineEntry(workspace, { issueId, type: 'review.verdict', data: { verdict: 'CHANGES_REQUESTED' } });
    appendPipelineEntry(workspace, { issueId, type: 'review.requested' });
    expect(await releaseHeldCodeRabbitReviews(issueId, workspace, { stage: 'rework' }, deps)).toBe(0);
    expect(deps.resolveTarget).not.toHaveBeenCalled();
  });

  it('continues after a workspace read failure and a failed release in the next workspace', async () => {
    const deps = setup();
    await hold(deps);
    await relayCodeRabbitReview({ ...event, reviewId: 101 }, deps);
    appendPipelineEntry(workspace, { issueId, type: 'verification.failed' });
    deps.writeFeedback.mockRejectedValueOnce(new Error('write failed'));
    const actions = await releaseHeldCodeRabbitFeedback(Date.now(), {
      ...deps,
      listWorkspaces: () => [{ path: join(workspace, '.overdeck'), issueId: 'PAN-2' }, ...deps.listWorkspaces()],
      readJournal: path => {
        if (path !== workspace) throw new Error('cannot read');
        return readPipelineJournal(path);
      },
    });
    expect(actions).toHaveLength(1);
    expect(deps.deliver).toHaveBeenCalledWith('agent-pan-1', expect.any(String), codeRabbitDedupKey(issueId, 101), 'rework');
    expect(heldCodeRabbitReviews(readPipelineJournal(workspace))).toHaveLength(1);
  });
});
