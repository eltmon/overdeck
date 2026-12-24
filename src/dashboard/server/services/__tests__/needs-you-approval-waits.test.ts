/**
 * PAN-7057: the shared pending-input feed, folded into the conversation list
 * the way the dashboard wires it, is how a parent learns that a child waits for
 * approval; a slow pane sweep never holds the list up (PAN-5805).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getConversationsPendingInputFeed: vi.fn() }));

vi.mock('../../../../lib/overdeck/conversation-reads.js', () => ({
  getConversationsPendingInputFeed: mocks.getConversationsPendingInputFeed,
}));
vi.mock('../../../../lib/overdeck/conversation-delivery.js', () => ({
  isCodexHooksReviewToolUseId: (id: string) => id.includes(':hooks-review:'),
}));
vi.mock('../../routes/conversations.js', () => ({ conversationReadDependencies: {} }));
vi.mock('../agent-snapshots-access.js', () => ({ readAgentSnapshots: vi.fn(async () => []) }));

const feed = await import('../needs-you-feed.js');
const { setApprovalWaitSource, withApprovalWaits } = await import('../../../../lib/overdeck/conversation-approval-waits.js');

const SINCE = '2026-12-21T14:56:09.000Z';
const list = (...names: string[]) => names.map((name) => ({ name, sessionAlive: true, pendingInputKinds: [], pendingInputCount: 0 }));

beforeEach(() => {
  vi.useFakeTimers();
  mocks.getConversationsPendingInputFeed.mockReset();
  feed._resetNeedsYouForTests();
  setApprovalWaitSource(feed.conversationApprovalWaits);
});
afterEach(() => {
  setApprovalWaitSource(null);
  vi.useRealTimers();
});

describe('approval waits in the conversation list', () => {
  it('marks a Claude Code prompt and a Codex approval, not a question or a Codex hooks review', async () => {
    mocks.getConversationsPendingInputFeed.mockResolvedValue({ body: [
      { name: 'claude', pendingPermission: { since: SINCE } },
      { name: 'codex', pendingAskUserQuestion: { toolUseId: 'codex-approval:conv-codex:7', askedAt: SINCE } },
      { name: 'hooks', pendingAskUserQuestion: { toolUseId: 'codex-approval:conv-hooks:hooks-review:1', askedAt: SINCE } },
      { name: 'asks', pendingAskUserQuestion: { toolUseId: 'toolu_1', askedAt: SINCE } },
    ] });
    const rows = await withApprovalWaits(list('claude', 'codex', 'hooks', 'asks')) as Array<{ approvalWaitingSince?: string }>;
    expect(rows.map((row) => row.approvalWaitingSince)).toEqual([SINCE, SINCE, undefined, undefined]);
  });

  it('answers within half a second while the pane sweep hangs, then from the finished sweep', async () => {
    let finish!: (read: unknown) => void;
    mocks.getConversationsPendingInputFeed.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const rows = list('claude');
    const first = withApprovalWaits(rows);
    await vi.advanceTimersByTimeAsync(500);
    expect(await first).toBe(rows);

    finish({ body: [{ name: 'claude', pendingPermission: { since: SINCE } }] });
    await vi.advanceTimersByTimeAsync(0);
    expect((await withApprovalWaits(rows))[0]).toMatchObject({ approvalWaitingSince: SINCE, pendingInputKinds: ['permissionRequest'] });
  });

  it('forgets the last good waits after a minute of failed reads', async () => {
    mocks.getConversationsPendingInputFeed.mockResolvedValueOnce({ body: [{ name: 'claude', pendingPermission: { since: SINCE } }] });
    const rows = list('claude');
    expect((await withApprovalWaits(rows))[0]).toMatchObject({ approvalWaitingSince: SINCE });
    mocks.getConversationsPendingInputFeed.mockResolvedValue({ body: { error: 'down' }, status: 503 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await withApprovalWaits(rows))[0]).toMatchObject({ approvalWaitingSince: SINCE });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await withApprovalWaits(rows)).toBe(rows);
  });
});
