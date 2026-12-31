/** PAN-8349 WI-5: a conversation row names the Overdeck tools that its running session gets only by a restart. */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ row: {} as Record<string, unknown>, live: true }));

vi.mock('../../../dashboard/server/services/dashboard-poll-snapshots.js', () => ({ getConversationLedgerCostsSnapshot: async () => [] }));
vi.mock('../conversations.js', () => ({
  listConversations: () => [fixture.row], listFavoritedIds: () => [], listVaultBrowseConversations: () => [], markConversationRunning: vi.fn(), markConversationEnded: vi.fn(),
}));
vi.mock('../../tmux.js', () => ({ listSessionNames: () => Effect.succeed([]), isHarnessProcessAlive: vi.fn() }));
vi.mock('../conversation-liveness.js', () => ({
  listLiveConversationSessions: async () => new Set(fixture.live ? ['conv-a'] : []),
  conversationHarnessAlive: async () => fixture.live,
}));
vi.mock('../conversation-reads.js', () => ({
  resolveSessionFile: async () => null,
  conversationTranscriptMissing: () => false,
  conversationNeedsTerminal: async () => false,
  askUserQuestionSnapshotFromScan: () => undefined,
}));
vi.mock('../../agents.js', () => ({ getAgentRuntimeStateSync: () => null }));
vi.mock('../conversation-delivery.js', () => ({ codexConversationPendingInput: async () => ({ kinds: [] }) }));
vi.mock('../conversation-pull-requests.js', () => ({ listPullRequestLinksForConversations: () => new Map() }));
vi.mock('../conversation-input-target.js', () => ({ readConversationInputTarget: async () => undefined }));
vi.mock('../../../dashboard/server/services/git-info.js', () => ({ resolveConversationGitInfo: async () => ({ branch: 'main', isWorktree: false }) }));

import { getEnrichedConversationList, withCurrentRows, invalidateConversationListEnrichmentCache } from '../conversation-list.js';
import { forgetToolReport, recordToolReport } from '../mcp-tool-reports.js';

/** The field as GET /api/conversations reads it: a possibly older build, then the values of now. */
const outdatedTools = async () => (await withCurrentRows(await getEnrichedConversationList(500, 0, { allowStale: true }), 500, 0))[0]?.['outdatedTools'];

beforeEach(() => {
  invalidateConversationListEnrichmentCache();
  fixture.live = true;
  fixture.row = { id: 1, name: 'a', tmuxSession: 'conv-a', status: 'active', endedAt: null, harness: 'codex', cwd: '/fixture', projectKey: 'project', title: 'a', totalCost: 0, totalTokens: 0 };
  recordToolReport('conv-a', { session: 's', startedAt: 1, outdated: { digest: 'd', added: ['new'], changed: ['old'] } }, { digest: 'd', names: ['new', 'old'] });
});
afterEach(() => { forgetToolReport('conv-a'); });

describe('outdatedTools of a conversation row', () => {
  it('names the tools of a live session, until its report is forgotten', async () => {
    expect(await outdatedTools()).toEqual({ added: ['new'], changed: ['old'] });
    // The same finished build of the list answers, but the field is read again.
    forgetToolReport('conv-a');
    expect(await outdatedTools()).toBeNull();
  });

  it('is null for an ended session', async () => {
    fixture.live = false;
    fixture.row = { ...fixture.row, status: 'ended', endedAt: '2026-12-31T20:00:00.000Z' };
    expect(await outdatedTools()).toBeNull();
  });
});
