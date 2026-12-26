import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { XBriefDocument, XBriefItem } from '../../../../src/lib/xbrief/types.js';
import { readPipelineJournal } from '../../../../src/lib/cloister/pipeline-journal.js';

const {
  mockMessageAgent,
  mockGetReviewStatus,
  mockWriteFeedbackFile,
  mockListSlotOwnership,
  mockResolveIssueFeedbackTarget,
  mockSurfaceIssueFeedbackNeedsYou,
} = vi.hoisted(() => ({
  mockMessageAgent: vi.fn(),
  mockGetReviewStatus: vi.fn(),
  mockWriteFeedbackFile: vi.fn(),
  mockListSlotOwnership: vi.fn(),
  mockResolveIssueFeedbackTarget: vi.fn(),
  mockSurfaceIssueFeedbackNeedsYou: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: vi.fn((_cmd, _args, _options, callback) => callback(null, '', '')),
  // PAN-3917: the forge read door shells out through promisified exec.
  exec: vi.fn((_cmd: string, _options: unknown, callback: (e: Error | null, stdout: string, stderr: string) => void) => {
    callback(null, '', '');
    return {} as never;
  }),
}));

vi.mock('../../../../src/lib/agents.js', () => ({
  messageAgent: mockMessageAgent,
}));

vi.mock('../../../../src/lib/agents/messaging.js', () => ({
  messageAgent: mockMessageAgent,
}));

vi.mock('../../../../src/lib/agents/agent-state.js', () => ({
  getAgentState: vi.fn(),
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  // PAN-3917: resolvePlanHome() asks projects.ts which repo owns `.pan/`.
  resolveInfraRepo: (_project: unknown, checkoutRoot: string) => ({ repoPath: checkoutRoot }),
  resolveProjectFromIssueSync: vi.fn(() => null),
}));

vi.mock('../../../../src/lib/review-status.js', () => ({
  getReviewStatusSync: mockGetReviewStatus,

  // PAN-3903: the pipeline read door's bulk read; falls back to the cache map.
  getReviewStatusesSync: () => ({}),
}));

vi.mock('../../../../src/lib/cloister/feedback-writer.js', () => ({
  writeFeedbackFile: mockWriteFeedbackFile,
}));

vi.mock('../../../../src/lib/cloister/swarm-slot-reconcile.js', () => ({
}));

vi.mock('../../../../src/lib/cloister/feedback-target.js', () => ({
  resolveIssueFeedbackTarget: mockResolveIssueFeedbackTarget,
  surfaceIssueFeedbackNeedsYou: mockSurfaceIssueFeedbackNeedsYou,
}));

function plan(items: XBriefItem[]): XBriefDocument {
  return {
    xBRIEFInfo: {
      version: '0.6',
      created: '2026-07-01T00:00:00.000Z',
      updated: '2026-07-01T00:00:00.000Z',
      author: 'test',
      description: 'test plan',
    },
    plan: {
      id: 'pan-2203',
      title: 'test plan',
      status: 'active',
      created: '2026-07-01T00:00:00.000Z',
      updated: '2026-07-01T00:00:00.000Z',
      items,
      edges: [],
    },
  };
}

function slotItem(id: string): XBriefItem {
  return {
    id,
    title: id,
    status: 'running',
    metadata: {
      readiness: 'ready',
      files_scope: [`src/${id}.ts`],
      files_scope_confidence: 'high',
      verify_commands: ['npm run typecheck'],
      expected_outputs: ['typecheck completes without errors'],
    },
  };
}

async function writePlan(doc: XBriefDocument): Promise<string> {
  const workspace = join(tmpdir(), `pan-verdict-routing-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(join(workspace, '.pan'), { recursive: true });
  await writeFile(join(workspace, '.pan', 'spec.vbrief.json'), JSON.stringify(doc, null, 2));
  return workspace;
}

describe('swarm verdict feedback routing', () => {
  beforeEach(() => {
    mockMessageAgent.mockReset();
    // PAN-3846 W7: review-verdict-feedback now counts a message as sent only
    // when the delivery outcome reports delivered:true (a confirmed turn). An
    // undefined mock return is delivered:false, which escalates instead. These
    // tests assert ROUTING — which target receives the message — so the default
    // outcome is a successful delivery, matching review-verdict-feedback.test.ts.
    mockMessageAgent.mockResolvedValue({ delivered: true, queuedToMail: false });
    mockGetReviewStatus.mockReset();
    mockWriteFeedbackFile.mockReset();
    mockListSlotOwnership.mockReset();
    mockGetReviewStatus.mockReturnValue({});
    mockWriteFeedbackFile.mockResolvedValue({
      success: true,
      filePath: '/tmp/workspace/.pan/feedback/001-review-agent-changes-requested.md',
      relativePath: '.pan/feedback/001-review-agent-changes-requested.md',
    });
    mockListSlotOwnership.mockReturnValue([]);
    mockResolveIssueFeedbackTarget.mockResolvedValue({ agentId: 'agent-pan-2203' });
    mockSurfaceIssueFeedbackNeedsYou.mockReset();
  });

  it('delivers a verdict to the swarm-aware resolved target', async () => {
    const workspacePath = await writePlan(plan([
      slotItem('wi-a'),
      slotItem('wi-b'),
    ]));
    mockResolveIssueFeedbackTarget.mockResolvedValue({ agentId: 'agent-pan-2203-slot-2' });

    const { deliverReviewVerdictFeedback } = await import('../../../../src/lib/cloister/review-verdict-feedback.js');
    const result = await deliverReviewVerdictFeedback({
      issueId: 'PAN-2203',
      verdict: 'blocked',
      notes: 'fix wi-b',
      workspacePath,
      slotItemId: 'wi-b',
      runId: 'agent-pan-2203-review-abcdef12',
    });

    expect(result.agentMessageSent).toBe(true);
    expect(mockResolveIssueFeedbackTarget).toHaveBeenCalledWith('PAN-2203', expect.objectContaining({ itemId: 'wi-b' }));
    expect(mockMessageAgent).toHaveBeenCalledWith(
      'agent-pan-2203-slot-2',
      expect.stringContaining('MUST READ: /tmp/workspace/.pan/feedback/001-review-agent-changes-requested.md'),
      'review-verdict',
      {
        owesRework: true,
        feedbackRedelivery: true,
        dedupKey: expect.stringMatching(/^review-feedback:pan-2203:[a-f0-9]{16}$/),
      },
    );
  });

  it('does not target the missing parent agent when the owning slot is resolvable', async () => {
    const workspacePath = await writePlan(plan([
      slotItem('wi-a'),
      slotItem('wi-b'),
    ]));
    mockResolveIssueFeedbackTarget.mockResolvedValue({ agentId: 'agent-pan-2203-slot-2' });
    mockMessageAgent.mockImplementation(async (agentId: string) => {
      if (agentId === 'agent-pan-2203') throw new Error('parent agent missing');
      return { delivered: true, queuedToMail: false };
    });

    const { deliverReviewVerdictFeedback } = await import('../../../../src/lib/cloister/review-verdict-feedback.js');
    const result = await deliverReviewVerdictFeedback({
      issueId: 'PAN-2203',
      verdict: 'failed',
      notes: 'fix wi-b',
      workspacePath,
      slotItemId: 'wi-b',
      runId: 'agent-pan-2203-review-abcdef12',
    });

    expect(result.agentMessageSent).toBe(true);
    expect(mockMessageAgent).toHaveBeenCalledTimes(1);
    expect(mockMessageAgent).toHaveBeenCalledWith(
      'agent-pan-2203-slot-2',
      expect.any(String),
      'review-verdict',
      {
        owesRework: true,
        feedbackRedelivery: true,
        dedupKey: expect.stringMatching(/^review-feedback:pan-2203:[a-f0-9]{16}$/),
      },
    );
    expect(mockMessageAgent).not.toHaveBeenCalledWith(
      'agent-pan-2203',
      expect.any(String),
    );
  });

  it('passes the slot item id into the shared resolver instead of guessing plan order', async () => {
    const workspacePath = await writePlan(plan([
      slotItem('wi-a'),
      slotItem('wi-b'),
      slotItem('wi-c'),
    ]));
    mockResolveIssueFeedbackTarget.mockResolvedValue({ agentId: 'agent-pan-2203-slot-1' });

    const { deliverReviewVerdictFeedback } = await import('../../../../src/lib/cloister/review-verdict-feedback.js');
    const result = await deliverReviewVerdictFeedback({
      issueId: 'PAN-2203',
      verdict: 'blocked',
      notes: 'fix wi-c',
      workspacePath,
      slotItemId: 'wi-c',
      runId: 'agent-pan-2203-review-abcdef12',
    });

    expect(result.agentMessageSent).toBe(true);
    expect(mockResolveIssueFeedbackTarget).toHaveBeenCalledWith('PAN-2203', expect.objectContaining({ itemId: 'wi-c' }));
    expect(mockMessageAgent).toHaveBeenCalledWith(
      'agent-pan-2203-slot-1',
      expect.stringContaining('MUST READ: /tmp/workspace/.pan/feedback/001-review-agent-changes-requested.md'),
      'review-verdict',
      {
        owesRework: true,
        feedbackRedelivery: true,
        dedupKey: expect.stringMatching(/^review-feedback:pan-2203:[a-f0-9]{16}$/),
      },
    );
    expect(mockMessageAgent).not.toHaveBeenCalledWith(
      'agent-pan-2203-slot-3',
      expect.any(String),
    );
  });

  it('reports undelivered feedback instead of falling back silently when no target is resolved', async () => {
    const workspacePath = await writePlan(plan([
      slotItem('wi-a'),
      slotItem('wi-b'),
      slotItem('wi-c'),
    ]));
    mockResolveIssueFeedbackTarget.mockResolvedValue({
      needsYou: true,
      reason: 'No live feedback target for PAN-2203 for item wi-c',
    });

    const { deliverReviewVerdictFeedback } = await import('../../../../src/lib/cloister/review-verdict-feedback.js');
    const result = await deliverReviewVerdictFeedback({
      issueId: 'PAN-2203',
      verdict: 'blocked',
      notes: 'fix wi-c',
      workspacePath,
      slotItemId: 'wi-c',
    });

    expect(result.agentMessageSent).toBe(false);
    expect(mockMessageAgent).not.toHaveBeenCalled();
    // PAN-7274: journaled; the undelivered-feedback patrol raises the row from it.
    expect(mockSurfaceIssueFeedbackNeedsYou).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspacePath).at(-1)).toMatchObject({
      type: 'feedback.undelivered',
      data: { kind: 'review', reason: 'No live feedback target for PAN-2203 for item wi-c', feedbackPath: '/tmp/workspace/.pan/feedback/001-review-agent-changes-requested.md' },
    });
  });
});
