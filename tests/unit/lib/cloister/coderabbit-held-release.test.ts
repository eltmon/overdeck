import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { codeRabbitDedupKey, relayCodeRabbitReview } from '../../../../src/lib/cloister/coderabbit-feedback.js';
import {
  heldCodeRabbitReviews, releaseHeldCodeRabbitFeedback, releaseHeldCodeRabbitReviews,
} from '../../../../src/lib/cloister/coderabbit-held-release.js';
import { holdApprovalForCodeRabbit } from '../../../../src/lib/cloister/coderabbit-verdict-hold.js';
import { appendPipelineEntry, readPipelineJournal } from '../../../../src/lib/cloister/pipeline-journal.js';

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
    resolveTarget: async () => ({ agentId: 'agent-pan-1' }),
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
    appendPipelineEntry(workspace, { issueId, type });
    deps.approvedAtHead.mockResolvedValue(true);
    vi.advanceTimersByTime(119_000);
    expect(await releaseHeldCodeRabbitFeedback(Date.now(), deps)).toEqual([]);
    expect(deps.deliver).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    await releaseHeldCodeRabbitFeedback(Date.now(), deps);
    expect(deps.deliver).toHaveBeenCalledWith('agent-pan-1', expect.stringContaining('Do not push'), expect.any(String), 'approved');
  });

  it('waits for GitHub until each unknown hold reaches 45 minutes', async () => {
    const deps = setup();
    await hold(deps);
    vi.advanceTimersByTime(5 * 60_000);
    await relayCodeRabbitReview({ ...event, reviewId: 101 }, deps);
    appendPipelineEntry(workspace, { issueId, type: 'review.verdict', data: { verdict: 'APPROVED', headSha: 'aaaaaaa' } });
    deps.approvedAtHead.mockResolvedValue(undefined);
    vi.advanceTimersByTime(3 * 60_000);
    expect(await releaseHeldCodeRabbitFeedback(Date.now(), deps)).toEqual([]);
    vi.advanceTimersByTime(38 * 60_000);
    await releaseHeldCodeRabbitFeedback(Date.now(), deps);
    expect(deps.deliver).toHaveBeenCalledWith('agent-pan-1', expect.any(String), codeRabbitDedupKey(issueId, 100), 'rework');
    expect(heldCodeRabbitReviews(readPipelineJournal(workspace)).map(entry => entry.data?.reviewId)).toEqual([101]);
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
