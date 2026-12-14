/**
 * PAN-4918 D-12: a conversation whose last turn ended on a usage-limit error is
 * not running a turn, whatever its runtime activity still says, so Pull here
 * and the pull service do not wait for it.
 */
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  transcript: '',
  list: vi.fn(),
  runtime: null as { state: string; currentTool?: string } | null,
  summary: { lastMessageId: null, messageCount: 0, streaming: false, isWorking: false, turnEnded: true, currentTool: null as string | null },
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
vi.mock('../conversation-usage-limit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../conversation-usage-limit.js')>();
  return { ...actual, transcriptEndsOnUsageLimit: vi.fn(actual.transcriptEndsOnUsageLimit) };
});

import { getEnrichedConversationList, invalidateConversationListEnrichmentCache } from '../conversation-list.js';
import { transcriptEndsOnUsageLimit } from '../conversation-usage-limit.js';

const CODEX_LIMIT_ROLLOUT = fileURLToPath(new URL('./fixtures/codex-usage-limit-rollout.jsonl', import.meta.url));

function jsonl(records: ReadonlyArray<unknown>): string {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

const userRecord = (timestamp: string) => ({ type: 'user', timestamp, message: { role: 'user', content: 'continue' } });
const limitRecord = (timestamp: string) => ({
  type: 'assistant',
  timestamp,
  isApiErrorMessage: true,
  apiErrorStatus: 429,
  error: 'rate_limit',
  quotaLimits: { status: 'rejected', resetsAt: 1788354000, rateLimitType: 'seven_day' },
  message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your weekly limit · resets 9am (America/New_York)" }] },
});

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

describe('conversation list isWorking after a usage-limit stop (PAN-4918 D-12)', () => {
  let dir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    invalidateConversationListEnrichmentCache();
    dir = await mkdtemp(join(tmpdir(), 'conv-list-usage-limit-'));
    fixture.transcript = join(dir, 'session.jsonl');
    fixture.runtime = { state: 'active', currentTool: 'Bash' };
    fixture.summary = { lastMessageId: null, messageCount: 0, streaming: false, isWorking: false, turnEnded: true, currentTool: null };
    fixture.list.mockReturnValue([row('claude-code')]);
  });

  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('(a) a live Claude Code row whose transcript ends on a usage limit is not working', async () => {
    await writeFile(fixture.transcript, jsonl([userRecord('2026-12-14T09:00:00.000Z'), limitRecord('2026-12-14T09:00:05.000Z')]));

    const listed = await listRow();

    expect(listed.sessionAlive).toBe(true);
    expect(listed.isWorking).toBe(false);
    expect(listed.currentTool).toBeNull();
  });

  it('(b) a user record after the limit record means a new turn, so the runtime decides again', async () => {
    await writeFile(fixture.transcript, jsonl([
      userRecord('2026-12-14T09:00:00.000Z'),
      limitRecord('2026-12-14T09:00:05.000Z'),
      userRecord('2026-12-14T13:01:00.000Z'),
    ]));

    const listed = await listRow();

    expect(listed.isWorking).toBe(true);
    expect(listed.currentTool).toBe('Bash');
  });

  it('(c) a Codex row whose activity says working and whose rollout ends on a usage limit is not working', async () => {
    fixture.list.mockReturnValue([row('codex')]);
    fixture.transcript = join(dir, 'rollout.jsonl');
    await copyFile(CODEX_LIMIT_ROLLOUT, fixture.transcript);
    fixture.summary = { ...fixture.summary, isWorking: true, turnEnded: false, currentTool: 'shell' };

    const listed = await listRow();

    expect(listed.isWorking).toBe(false);
    expect(listed.currentTool).toBeNull();
  });

  it('(d) a row that is not working never reads the transcript for the usage-limit check', async () => {
    fixture.runtime = { state: 'idle' };
    await writeFile(fixture.transcript, jsonl([userRecord('2026-12-14T09:00:00.000Z'), limitRecord('2026-12-14T09:00:05.000Z')]));

    const listed = await listRow();

    expect(listed.isWorking).toBe(false);
    expect(transcriptEndsOnUsageLimit).not.toHaveBeenCalled();
  });
});
