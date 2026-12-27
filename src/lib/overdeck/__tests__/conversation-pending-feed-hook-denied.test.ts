/**
 * PAN-5048: a hook-denied AskUserQuestion stays in the pending-input feed
 * across the bookkeeping records Claude Code writes after the restated
 * question, and leaves only when a human-origin answer follows.
 */
import { mkdtempSync, rmSync, appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { listConversations } = vi.hoisted(() => ({ listConversations: vi.fn() }));
vi.mock('../conversations.js', () => ({ listConversations }));
vi.mock('../conversation-kickoff-store.js', () => ({ listHeldKickoffNames: () => new Set(), heldKickoffFocus: () => null }));
vi.mock('../conversation-delivery.js', () => ({ codexConversationPendingInput: async () => ({}) }));
vi.mock('../conversation-pane-choice.js', () => ({ claudeConversationPaneChoice: () => null }));
vi.mock('../conversation-permission.js', () => ({
  readConversationPermission: async () => ({ pendingPermission: null, paneText: null }),
  conversationPendingPermission: async () => null,
}));

import { getConversationsPendingInputFeed } from '../conversation-reads.js';

interface JsonlLine {
  timestamp?: string;
  type?: string;
  origin?: { kind: string };
  message?: { role?: string; content?: unknown };
  subtype?: string;
  attachment?: unknown;
}

function askToolUse(id: string): unknown {
  return {
    type: 'tool_use',
    id,
    name: 'AskUserQuestion',
    input: {
      questions: [{ question: 'Which tree?', header: 'Tree', multiSelect: false, options: [{ label: 'Oak', description: 'd' }, { label: 'Pine', description: 'd' }] }],
    },
  };
}

function toolResult(toolUseId: string, opts: { content?: string; is_error?: boolean } = {}): unknown {
  return { type: 'tool_result', tool_use_id: toolUseId, content: opts.content ?? 'ok', ...(opts.is_error !== undefined ? { is_error: opts.is_error } : {}) };
}

function deniedAuq(toolId: string): JsonlLine[] {
  const denyReason = 'Your question has been surfaced to the operator in the Overdeck dashboard (PAN-1520), where they answer it directly.';
  return [
    { timestamp: '2026-05-26T01:00:00Z', type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Call AskUserQuestion once about which tree to plant.' } },
    { timestamp: '2026-05-26T01:00:01Z', type: 'assistant', message: { content: [askToolUse(toolId)] } },
    { timestamp: '2026-05-26T01:00:02Z', type: 'attachment', attachment: { type: 'hook_success', hookName: 'PreToolUse:AskUserQuestion' } },
    { timestamp: '2026-05-26T01:00:02Z', type: 'attachment', attachment: { type: 'hook_additional_context', content: ['Restate the following…'] } },
    { timestamp: '2026-05-26T01:00:03Z', type: 'user', message: { content: [toolResult(toolId, { content: `PreToolUse:AskUserQuestion hook error: ${denyReason}`, is_error: true })] } },
    { timestamp: '2026-05-26T01:00:04Z', type: 'assistant', message: { content: [{ type: 'text', text: 'Which tree should we plant? 1. Oak 2. Pine' }] } },
  ];
}

function bookkeepingRecords(): JsonlLine[] {
  return [
    { timestamp: '2026-05-26T01:00:05Z', type: 'system', subtype: 'stop_hook_summary' },
    { timestamp: '2026-05-26T01:00:06Z', type: 'system', subtype: 'turn_duration' },
    { timestamp: '2026-05-26T01:00:07Z', type: 'last-prompt' },
    { timestamp: '2026-05-26T01:00:08Z', type: 'ai-title' },
    { timestamp: '2026-05-26T01:00:09Z', type: 'mode' },
    { timestamp: '2026-05-26T01:00:10Z', type: 'permission-mode' },
    { timestamp: '2026-05-26T01:00:11Z', type: 'atis-latch' },
    { timestamp: '2026-05-26T01:00:12Z', type: 'file-history-snapshot' },
    { timestamp: '2026-05-26T01:00:13Z', type: 'cost-state' },
  ];
}

function humanAnswer(toolId: string): JsonlLine {
  return { timestamp: '2026-05-26T01:00:20Z', type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: `Operator answered the pending question: ${toolId} A: Oak` } };
}

function row(partial: Record<string, unknown> & { name: string; tmuxSession: string }) {
  return { forkStatus: null, clearedToConvId: null, harness: 'claude-code', title: null, issueId: null, ...partial };
}

describe('getConversationsPendingInputFeed hook-denied question', () => {
  let testDir: string;
  let transcriptPath: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'pan-5048-feed-'));
    transcriptPath = join(testDir, 'conv-5048.jsonl');
    listConversations.mockReturnValue([row({ name: '5048', tmuxSession: 'conv-5048' })]);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  function writeLines(lines: JsonlLine[]) {
    writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join('\n'), 'utf-8');
  }

  it('lists the hook-denied question on two reads while bookkeeping records are appended', async () => {
    writeLines(deniedAuq('toolu_5048a'));
    const deps = {
      resolveSessionFile: async () => transcriptPath,
      listSessionNames: async () => ['conv-5048'],
    };

    const first = await getConversationsPendingInputFeed(deps);
    const firstRows = first.body as Array<{ name: string; pendingAskUserQuestion?: { toolUseId: string } }>;
    expect(firstRows).toHaveLength(1);
    expect(firstRows[0].name).toBe('5048');
    expect(firstRows[0].pendingAskUserQuestion?.toolUseId).toBe('toolu_5048a');

    appendFileSync(transcriptPath, `\n${bookkeepingRecords().map((l) => JSON.stringify(l)).join('\n')}`);
    const second = await getConversationsPendingInputFeed(deps);
    const secondRows = second.body as Array<{ name: string; pendingAskUserQuestion?: { toolUseId: string } }>;
    expect(secondRows).toHaveLength(1);
    expect(secondRows[0].name).toBe('5048');
    expect(secondRows[0].pendingAskUserQuestion?.toolUseId).toBe('toolu_5048a');
  });

  it('lists a conversation once its plan is ready, not while it drafts the plan (PAN-7478)', async () => {
    const deps = { resolveSessionFile: async () => transcriptPath, listSessionNames: async () => ['conv-5048'] };
    const planTool = (id: string, name: string): JsonlLine => ({ timestamp: '2026-05-26T01:00:01Z', type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: { plan: 'p' } }] } });
    const drafting = [planTool('toolu_enter', 'EnterPlanMode'), { timestamp: '2026-05-26T01:00:02Z', type: 'user', message: { content: [toolResult('toolu_enter')] } }];
    writeLines(drafting);
    expect((await getConversationsPendingInputFeed(deps)).body).toEqual([]);

    writeLines([...drafting, planTool('toolu_exit', 'ExitPlanMode')]);
    expect((await getConversationsPendingInputFeed(deps)).body).toMatchObject([{ name: '5048', pendingProposedPlan: { toolUseId: 'toolu_exit' } }]);
  });

  it('drops the row once a human-origin answer is appended', async () => {
    writeLines([...deniedAuq('toolu_5048a'), ...bookkeepingRecords()]);
    const deps = {
      resolveSessionFile: async () => transcriptPath,
      listSessionNames: async () => ['conv-5048'],
    };

    appendFileSync(transcriptPath, `\n${JSON.stringify(humanAnswer('toolu_5048a'))}`);
    const response = await getConversationsPendingInputFeed(deps);
    expect(response.body).toEqual([]);
  });
});
