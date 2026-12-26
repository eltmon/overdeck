/**
 * PAN-7020: runningBackgroundTaskCount is read only for a live claude-jsonl row,
 * via the shared server-side counter, and never fails the row on a rejection.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  transcript: '',
  list: vi.fn(),
  runtime: null as { state: string; currentTool?: string } | null,
  summary: { lastMessageId: null, messageCount: 0, streaming: false, isWorking: false, turnEnded: true, currentTool: null as string | null },
  count: vi.fn(),
}));

vi.mock('../../../dashboard/server/services/dashboard-poll-snapshots.js', () => ({ getConversationLedgerCostsSnapshot: async () => [] }));
vi.mock('../conversations.js', () => ({
  listConversations: fixture.list, listFavoritedIds: () => [], markConversationRunning: vi.fn(), markConversationEnded: vi.fn(),
}));
vi.mock('../../tmux.js', () => ({ listSessionNames: () => Effect.succeed([]), isHarnessProcessAlive: vi.fn() }));
vi.mock('../conversation-liveness.js', () => ({
  listLiveConversationSessions: async () => new Set(['conv-a']),
  conversationHarnessAlive: async () => true,
}));
vi.mock('../conversation-reads.js', () => ({
  resolveSessionFile: async () => fixture.transcript,
  conversationTranscriptMissing: () => false,
  conversationNeedsTerminal: async () => false,
  askUserQuestionSnapshotFromScan: () => undefined,
}));
vi.mock('../../agents.js', () => ({ getAgentRuntimeStateSync: () => fixture.runtime }));
vi.mock('../../../dashboard/server/services/conversation-service.js', () => ({
  summarizeConversationActivity: async () => fixture.summary,
}));
vi.mock('../../agent-enrichment.js', () => ({ scanPendingInputs: async () => ({}) }));
vi.mock('../conversation-delivery.js', () => ({ codexConversationPendingInput: async () => ({ kinds: [] }) }));
vi.mock('../conversation-pull-requests.js', () => ({ listPullRequestLinksForConversations: () => new Map() }));
vi.mock('../conversation-input-target.js', () => ({ readConversationInputTarget: async () => undefined }));
vi.mock('../../../dashboard/server/services/git-info.js', () => ({
  resolveConversationGitInfo: async () => ({ branch: 'main', isWorktree: false }),
}));
vi.mock('../../../dashboard/server/services/conversation/background-task-count.js', () => ({
  countRunningBackgroundTasks: fixture.count,
}));

import { getEnrichedConversationList, invalidateConversationListEnrichmentCache } from '../conversation-list.js';
import { countRunningBackgroundTasks } from '../../../dashboard/server/services/conversation/background-task-count.js';

function row(harness: string) {
  return {
    id: 1, name: 'conv-a', tmuxSession: 'conv-a', status: 'active', harness, cwd: '/fixture',
    projectKey: 'project', title: 'conv-a', totalCost: 0, totalTokens: 0,
  };
}

async function listRow(): Promise<Record<string, unknown>> {
  const [listed] = (await getEnrichedConversationList(500, 0)) as Array<Record<string, unknown>>;
  return listed;
}

describe('conversation list background task count (PAN-7020)', () => {
  let dir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    invalidateConversationListEnrichmentCache();
    dir = await mkdtemp(join(tmpdir(), 'conv-list-background-tasks-'));
    fixture.transcript = join(dir, 'session.jsonl');
    await writeFile(fixture.transcript, '');
    fixture.runtime = { state: 'active', currentTool: null };
    fixture.summary = { lastMessageId: null, messageCount: 0, streaming: false, isWorking: false, turnEnded: true, currentTool: null };
    fixture.count.mockResolvedValue(2);
    fixture.list.mockReturnValue([row('claude-code')]);
  });

  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('reads the mocked count for a live claude-code row', async () => {
    const listed = await listRow();

    expect(listed.sessionAlive).toBe(true);
    expect(listed.runningBackgroundTaskCount).toBe(2);
    expect(countRunningBackgroundTasks).toHaveBeenCalledWith(fixture.transcript);
  });

  it('reads 0 for a live codex row without calling the counter', async () => {
    fixture.list.mockReturnValue([row('codex')]);

    const listed = await listRow();

    expect(listed.sessionAlive).toBe(true);
    expect(listed.runningBackgroundTaskCount).toBe(0);
    expect(countRunningBackgroundTasks).not.toHaveBeenCalled();
  });

  it('reads 0 when the counter rejects', async () => {
    fixture.count.mockRejectedValue(new Error('scan failed'));

    const listed = await listRow();

    expect(listed.runningBackgroundTaskCount).toBe(0);
  });
});
