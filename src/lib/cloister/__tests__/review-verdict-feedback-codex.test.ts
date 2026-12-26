/**
 * PAN-6190: a CHANGES_REQUESTED review verdict reaches a Codex-harness work
 * agent. The delivery door refuses a keyed message to a Codex app-server agent
 * ("cannot enforce a dedup key"); the relay then retries unkeyed, which the
 * app-server tier delivers. Every outcome is journaled: `feedback.delivered`
 * when the agent was told, `feedback.undelivered` with the reason when not.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  writeFeedbackFile: vi.fn(),
  messageAgent: vi.fn(),
  resolveIssueFeedbackTarget: vi.fn(),
  surfaceIssueFeedbackNeedsYou: vi.fn(),
}));

vi.mock('../../projects.js', () => ({ resolveProjectFromIssueSync: () => null }));
vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: () => undefined }));
vi.mock('../pr-facts.js', () => ({
  getPrFacts: async () => ({ headSha: 'cba7a200deadbeef', url: null }),
}));
vi.mock('../feedback-writer.js', () => ({ writeFeedbackFile: mocks.writeFeedbackFile }));
vi.mock('../feedback-target.js', () => ({
  resolveIssueFeedbackTarget: mocks.resolveIssueFeedbackTarget,
  surfaceIssueFeedbackNeedsYou: mocks.surfaceIssueFeedbackNeedsYou,
}));
vi.mock('../../agents/messaging.js', () => ({ messageAgent: mocks.messageAgent }));

import { readPipelineJournal } from '../pipeline-journal.js';
import { deliverReviewVerdictFeedback } from '../review-verdict-feedback.js';

/** The exact refusal `deliverKeyedAgentMessage` throws for a Codex app-server target. */
const CODEX_KEYED_REFUSAL =
  'MessageDeliveryFailed: keyed delivery failed for agent-pan-6039 (messageAgent:internal): the Codex app-server tier cannot enforce a dedup key';

describe('deliverReviewVerdictFeedback to a Codex-harness work agent (PAN-6190)', () => {
  let workspace: string;
  let feedbackPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    workspace = mkdtempSync(join(tmpdir(), 'pan-6190-relay-'));
    feedbackPath = join(workspace, '.pan', 'feedback', '001-review-agent-changes-requested.md');
    mocks.writeFeedbackFile.mockResolvedValue({
      success: true,
      relativePath: '.pan/feedback/001-review-agent-changes-requested.md',
      filePath: feedbackPath,
    });
    mocks.resolveIssueFeedbackTarget.mockResolvedValue({ agentId: 'agent-pan-6039' });
    mocks.surfaceIssueFeedbackNeedsYou.mockResolvedValue(undefined);
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it('writes the feedback file, retries the refused keyed nudge unkeyed, and journals feedback.delivered', async () => {
    mocks.messageAgent
      .mockRejectedValueOnce(new Error(CODEX_KEYED_REFUSAL))
      .mockResolvedValueOnce({ delivered: true, queuedToMail: true });

    const result = await deliverReviewVerdictFeedback({
      issueId: 'PAN-6039',
      verdict: 'blocked',
      notes: 'Page-synthesized copy events reach the OS clipboard',
      workspacePath: workspace,
      runId: 'agent-pan-6039-review-cba7a200',
    });

    expect(mocks.writeFeedbackFile).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'PAN-6039',
      workspacePath: workspace,
      specialist: 'review-agent',
      outcome: 'changes-requested',
    }));
    expect(result).toMatchObject({ feedbackPath, agentMessageSent: true });
    expect(result.undeliveredReason).toBeUndefined();

    expect(mocks.messageAgent).toHaveBeenCalledTimes(2);
    const [keyedAgent, keyedMessage, , keyedOpts] = mocks.messageAgent.mock.calls[0]!;
    expect(keyedAgent).toBe('agent-pan-6039');
    expect(keyedMessage).toContain(`MUST READ: ${feedbackPath}`);
    expect(keyedOpts).toMatchObject({ owesRework: true, dedupKey: expect.stringMatching(/^review-feedback:pan-6039:/) });
    const [, unkeyedMessage, , unkeyedOpts] = mocks.messageAgent.mock.calls[1]!;
    expect(unkeyedMessage).toBe(keyedMessage);
    expect(unkeyedOpts).not.toHaveProperty('dedupKey');

    const journal = readPipelineJournal(workspace);
    const delivered = journal.filter((entry) => entry.type === 'feedback.delivered');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.data).toMatchObject({ kind: 'review', agentId: 'agent-pan-6039', dedupKey: keyedOpts.dedupKey });
    expect(journal.some((entry) => entry.type === 'feedback.undelivered')).toBe(false);
    expect(mocks.surfaceIssueFeedbackNeedsYou).not.toHaveBeenCalled();
  });

  it('journals feedback.undelivered with the reason when the nudge cannot land', async () => {
    mocks.messageAgent.mockRejectedValue(new Error('Command failed: tmux -L overdeck … no current target'));

    const result = await deliverReviewVerdictFeedback({
      issueId: 'PAN-6039',
      verdict: 'blocked',
      workspacePath: workspace,
      runId: 'agent-pan-6039-review-cba7a200',
    });

    expect(result.agentMessageSent).toBe(false);
    expect(result.undeliveredReason).toBe('Feedback delivery to agent-pan-6039 failed: Command failed: tmux -L overdeck … no current target');
    const undelivered = readPipelineJournal(workspace).filter((entry) => entry.type === 'feedback.undelivered');
    expect(undelivered).toHaveLength(1);
    expect(undelivered[0]!.data).toMatchObject({
      kind: 'review',
      reason: result.undeliveredReason,
      dedupKey: expect.stringMatching(/^review-feedback:pan-6039:/),
      feedbackPath,
    });
    // PAN-7274: no row from here; the patrol that reads the entry raises it and clears it again.
    expect(mocks.surfaceIssueFeedbackNeedsYou).not.toHaveBeenCalled();
  });

  it('raises the row at once for an issue with no workspace, which has no journal', async () => {
    mocks.messageAgent.mockRejectedValue(new Error('pane gone'));
    const result = await deliverReviewVerdictFeedback({ issueId: 'PAN-6039', verdict: 'blocked', workspacePath: join(workspace, 'gone') });
    expect(mocks.surfaceIssueFeedbackNeedsYou).toHaveBeenCalledWith('PAN-6039', result.undeliveredReason, expect.objectContaining({ specialist: 'review-agent' }));
  });

  it('journals feedback.undelivered when no live work agent can be resolved', async () => {
    mocks.resolveIssueFeedbackTarget.mockResolvedValue({ needsYou: true, reason: 'No live feedback target for PAN-6039' });

    const result = await deliverReviewVerdictFeedback({ issueId: 'PAN-6039', verdict: 'blocked', workspacePath: workspace });

    expect(mocks.messageAgent).not.toHaveBeenCalled();
    expect(result.undeliveredReason).toBe('No live feedback target for PAN-6039');
    const undelivered = readPipelineJournal(workspace).filter((entry) => entry.type === 'feedback.undelivered');
    expect(undelivered.map((entry) => entry.data?.reason)).toEqual(['No live feedback target for PAN-6039']);
  });
});
