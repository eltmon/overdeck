import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveProjectFromIssueSync: vi.fn(),
  getReviewStatusSync: vi.fn(),
  writeFeedbackFile: vi.fn(),
  messageAgent: vi.fn(),
  resolveIssueFeedbackTarget: vi.fn(),
  markWorkspaceStuck: vi.fn(),
  runGh: vi.fn(),
}));

vi.mock('../../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.runGh }));

vi.mock('../../projects.js', async (original) => ({
  ...(await original<object>()),
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
}));

vi.mock('../../review-status.js', () => ({
  getReviewStatusSync: mocks.getReviewStatusSync,
  markWorkspaceStuck: mocks.markWorkspaceStuck,

  // PAN-3903: the pipeline read door's bulk read; falls back to the cache map.
  getReviewStatusesSync: () => ({}),
}));

vi.mock('../feedback-writer.js', () => ({
  writeFeedbackFile: mocks.writeFeedbackFile,
}));

vi.mock('../feedback-target.js', () => ({
  resolveIssueFeedbackTarget: mocks.resolveIssueFeedbackTarget,
  surfaceIssueFeedbackNeedsYou: (issueId: string, reason: string, details: Record<string, unknown> = {}) => {
    mocks.markWorkspaceStuck(issueId, 'feedback_delivery_needs_you', {
      reason,
      ...details,
    });
  },
}));

vi.mock('../../agents.js', () => ({
  messageAgent: mocks.messageAgent,
}));

import { privateTicketRepo, TICKET, ticketJson, type PrivateTicketRepo } from '../../../../tests/helpers/private-ticket-repo.js';
import { readPipelineJournal } from '../pipeline-journal.js';
import { deliverReviewVerdictFeedback } from '../review-verdict-feedback.js';

describe('deliverReviewVerdictFeedback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveProjectFromIssueSync.mockReturnValue(null);
    mocks.getReviewStatusSync.mockReturnValue(undefined);
    mocks.writeFeedbackFile.mockResolvedValue({
      success: true,
      relativePath: '.pan/feedback/001-review-agent-blocked.md',
      filePath: '/tmp/overdeck/workspaces/feature-pan-1917/.pan/feedback/001-review-agent-blocked.md',
    });
    mocks.resolveIssueFeedbackTarget.mockReturnValue({
      needsYou: true,
      reason: 'No live feedback target for PAN-1917',
    });
    mocks.markWorkspaceStuck.mockImplementation(() => {
      throw new Error('SQLITE_READONLY: attempt to write a readonly database');
    });
    mocks.messageAgent.mockResolvedValue(undefined);
  });

  it('swallows a readonly DB failure when marking review feedback as needing human attention', async () => {
    const result = await deliverReviewVerdictFeedback({
      issueId: 'PAN-1917',
      verdict: 'blocked',
      notes: 'Blocked by missing dependency',
      workspacePath: '/tmp/overdeck/workspaces/feature-pan-1917',
    });

    expect(result).toEqual(expect.objectContaining({
      feedbackPath: '/tmp/overdeck/workspaces/feature-pan-1917/.pan/feedback/001-review-agent-blocked.md',
      agentMessageSent: false,
    }));
    expect(mocks.markWorkspaceStuck).toHaveBeenCalledWith('PAN-1917', 'feedback_delivery_needs_you', expect.objectContaining({
      reason: 'No live feedback target for PAN-1917',
      specialist: 'review-agent',
      feedbackPath: '/tmp/overdeck/workspaces/feature-pan-1917/.pan/feedback/001-review-agent-blocked.md',
    }));
  });
});

describe('the agent waits for memory (PAN-8472)', () => {
  let workspace: string;

  beforeEach(() => {
    vi.clearAllMocks();
    workspace = mkdtempSync(join(tmpdir(), 'review-waits-'));
    mocks.resolveProjectFromIssueSync.mockReturnValue(null);
    mocks.writeFeedbackFile.mockResolvedValue({ success: true, filePath: join(workspace, 'feedback.md') });
    mocks.resolveIssueFeedbackTarget.mockResolvedValue({ waitsForMemory: true, reason: 'too little memory' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('journals the message with its key, and reports nothing as undelivered', async () => {
    const result = await deliverReviewVerdictFeedback({ issueId: 'PAN-1917', verdict: 'blocked', workspacePath: workspace, runId: 'run-1' });

    expect(result).toMatchObject({ agentMessageSent: false, waitingReason: 'too little memory' });
    expect(result.undeliveredReason).toBeUndefined();
    expect(mocks.messageAgent).not.toHaveBeenCalled();
    expect(mocks.markWorkspaceStuck).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspace)).toEqual([expect.objectContaining({
      type: 'feedback.waiting',
      source: 'review-verdict-feedback',
      data: expect.objectContaining({
        kind: 'review',
        dedupKey: expect.stringMatching(/^review-feedback:pan-1917:/),
        message: expect.stringContaining(`MUST READ: ${join(workspace, 'feedback.md')}`),
        reason: 'too little memory',
      }),
    })]);
  });
});

describe('the comment on the pull request (PAN-8090)', () => {
  const REPORT = `## Verdict: CHANGES_REQUESTED\n\n## Blocking Findings\n\n### [correctness] It counts too much — \`src/a.ts:12\`\n\nThe ticket says: ${TICKET.body}\n\n### [requirements] ${TICKET.title} — \`src/b.ts\`\n\nStill lost.\n`;
  let number = 800;
  let repo: PrivateTicketRepo;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = privateTicketRepo(`ABC-${++number}`);
    const run = join(repo.workspace, '.pan', 'review', 'run-1');
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, 'synthesis.md'), REPORT);
    mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'app', projectName: 'App', projectPath: repo.source });
    mocks.writeFeedbackFile.mockResolvedValue({ success: true, filePath: join(repo.workspace, 'feedback.md') });
    mocks.resolveIssueFeedbackTarget.mockReturnValue({ needsYou: true, reason: 'none' });
    mocks.runGh.mockImplementation(async (args: string[]) => ({ stdout: args[0] === 'issue' ? ticketJson() : '' }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    repo.remove();
  });

  const deliver = async () => {
    await deliverReviewVerdictFeedback({ issueId: repo.id, verdict: 'blocked', notes: 'top blocker', workspacePath: repo.workspace, prUrl: 'https://github.com/o/code/pull/7', runId: 'run-1' });
    const args = mocks.runGh.mock.calls.map(([one]) => one as string[]).find((one) => one.some((part) => part.startsWith('body=')))!;
    return { comment: args.find((part) => part.startsWith('body='))!.slice('body='.length), file: mocks.writeFeedbackFile.mock.calls[0]![0].markdownBody as string };
  };

  it('has the verdict and the findings of a private ticket, and the file has the report', async () => {
    const { comment, file } = await deliver();
    expect(comment).toBe(`# Review CHANGES REQUESTED for ${repo.id}\n\n2 findings:\n\n- [correctness] It counts too much — \`src/a.ts:12\`\n- Finding in \`src/b.ts\`\n\nThe report is in the workspace.`);
    expect(file).toContain(REPORT.trim());
  });

  it('is the whole report in a project with one repository', async () => {
    repo.register({ issues_repo: undefined });
    const { comment, file } = await deliver();
    expect(comment).toBe(file);
    expect(comment).toContain(REPORT.trim());
  });
});
