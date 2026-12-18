/**
 * PAN-5048: unknown liveness is not "nothing is live" — the pending-input
 * feed must answer 503 liveness-unknown, never a successful empty list.
 */
import { describe, expect, it, vi } from 'vitest';

const { listConversations } = vi.hoisted(() => ({ listConversations: vi.fn() }));
vi.mock('../conversations.js', () => ({ listConversations }));
vi.mock('../conversation-kickoff-store.js', () => ({ listHeldKickoffNames: () => new Set(), heldKickoffFocus: () => null }));
vi.mock('../conversation-delivery.js', () => ({ codexConversationPendingInput: async () => ({}) }));
vi.mock('../conversation-pane-choice.js', () => ({ claudeConversationPaneChoice: () => null }));
vi.mock('../conversation-permission.js', () => ({
  readConversationPermission: async () => ({
    pendingPermission: {
      signature: 'sig', answerable: true, agentLabel: 'Main agent', agentKey: null,
      toolName: 'Bash', header: null, clipped: false,
    },
    paneText: null,
  }),
  conversationPendingPermission: async () => null,
}));

import { getConversationsPendingInputFeed } from '../conversation-reads.js';

function row(partial: Record<string, unknown> & { name: string; tmuxSession: string }) {
  return { forkStatus: null, clearedToConvId: null, harness: 'claude-code', title: null, issueId: null, ...partial };
}

describe('getConversationsPendingInputFeed liveness-unknown', () => {
  it('returns 503 liveness-unknown and reads no transcript when liveness is unknown', async () => {
    listConversations.mockReturnValue([row({ name: 'conv-x', tmuxSession: 'conv-x' })]);
    const resolveSessionFile = vi.fn().mockResolvedValue(null);

    const response = await getConversationsPendingInputFeed({
      resolveSessionFile,
      listSessionNames: async () => null,
    });

    expect(response).toEqual({ status: 503, body: { error: 'Conversation liveness is unknown', code: 'liveness-unknown' } });
    expect(resolveSessionFile).not.toHaveBeenCalled();
  });

  it('returns 200 rows when liveness is known', async () => {
    listConversations.mockReturnValue([row({ name: 'conv-x', tmuxSession: 'conv-x' })]);
    const resolveSessionFile = vi.fn().mockResolvedValue(null);

    const response = await getConversationsPendingInputFeed({
      resolveSessionFile,
      listSessionNames: async () => ['conv-x'],
    });
    const rows = response.body as Array<{ name: string }>;

    expect(response.status).toBeUndefined();
    expect(rows.some((r) => r.name === 'conv-x')).toBe(true);
  });

  it('returns an empty success when liveness is known and nothing is live', async () => {
    listConversations.mockReturnValue([row({ name: 'conv-x', tmuxSession: 'conv-x' })]);
    const resolveSessionFile = vi.fn().mockResolvedValue(null);

    const response = await getConversationsPendingInputFeed({
      resolveSessionFile,
      listSessionNames: async () => [],
    });

    expect(response.status).toBeUndefined();
    expect(response.body).toEqual([]);
  });
});
