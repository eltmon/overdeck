/**
 * PAN-5028: seam test from a hook-denied AskUserQuestion transcript to
 * `list_pending_input`. Runs the real `getConversationsPendingInputFeed()`,
 * `buildNeedsYou()`, `localNeedsYou()` and the `list_pending_input` MCP tool
 * back to back with no mock between them, so a shape disagreement between any
 * two of those functions (the PAN-6440 `status === undefined` vs
 * `status === 200` bug) fails this test instead of only a test that mocks the
 * hop before it.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { listConversations } = vi.hoisted(() => ({ listConversations: vi.fn() }));
// Spread the real module: routes/needs-you.js and tools-approve.js load more of the graph than
// the PAN-5048 test, and a bare factory would throw if any of them reads another conversations.js
// export at load time.
vi.mock('../../../../lib/overdeck/conversations.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listConversations,
}));
vi.mock('../../../../lib/overdeck/conversation-kickoff-store.js', () => ({
  listHeldKickoffNames: () => new Set(),
  heldKickoffFocus: () => null,
}));
vi.mock('../../../../lib/overdeck/conversation-delivery.js', () => ({
  codexConversationPendingInput: async () => ({}),
}));
vi.mock('../../../../lib/overdeck/conversation-pane-choice.js', () => ({
  claudeConversationPaneChoice: () => null,
}));
vi.mock('../../../../lib/overdeck/conversation-permission.js', () => ({
  readConversationPermission: async () => ({ pendingPermission: null, paneText: null }),
  conversationPendingPermission: async () => null,
}));
// pendingConversations() imports routes/conversations.js only for these deps; the real module
// pulls in the whole server.
const deps = vi.hoisted(() => ({ transcriptPath: '' }));
vi.mock('../../routes/conversations.js', () => ({
  conversationReadDependencies: {
    resolveSessionFile: async () => deps.transcriptPath,
    listSessionNames: async () => ['conv-5028'],
  },
}));
vi.mock('../agent-snapshots-access.js', () => ({ readAgentSnapshots: vi.fn(async () => []) }));

const feed = await import('../needs-you-feed.js');
const { localNeedsYou } = await import('../../routes/needs-you.js');
const { APPROVE_TOOLS } = await import('../../../../lib/mcp/tools-approve.js');
const listPendingInput = APPROVE_TOOLS.find((tool) => tool.name === 'list_pending_input')!;

const DENY_REASON =
  'PreToolUse:AskUserQuestion hook error: Your question has been surfaced to the operator in the Overdeck dashboard (PAN-1520), where they answer it directly. Restate the question and its options to the operator as a short plain-text message and wait for their reply (it arrives as a normal user message).';

function deniedAuqRecords(): unknown[] {
  return [
    { type: 'user', origin: { kind: 'human' }, timestamp: '2026-12-18T01:00:00Z', message: { role: 'user', content: 'Ask one question.' } },
    {
      type: 'assistant',
      timestamp: '2026-12-18T01:00:01Z',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_5028',
            name: 'AskUserQuestion',
            input: {
              questions: [
                {
                  question: 'Which tree?',
                  header: 'Tree',
                  multiSelect: false,
                  options: [
                    { label: 'Oak', description: 'Plant an oak' },
                    { label: 'Pine', description: 'Plant a pine' },
                  ],
                },
              ],
            },
          },
        ],
      },
    },
    { type: 'attachment', timestamp: '2026-12-18T01:00:02Z', attachment: { type: 'hook_success', hookName: 'PreToolUse:AskUserQuestion' } },
    {
      type: 'user',
      timestamp: '2026-12-18T01:00:03Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_5028', is_error: true, content: DENY_REASON }] },
    },
    { type: 'assistant', timestamp: '2026-12-18T01:00:04Z', message: { content: [{ type: 'text', text: 'Which tree? 1. Oak 2. Pine' }] } },
    { type: 'system', timestamp: '2026-12-18T01:00:05Z', subtype: 'stop_hook_summary' },
  ];
}

function humanAnswerRecord(): unknown {
  return {
    type: 'user',
    origin: { kind: 'human' },
    timestamp: '2026-12-18T01:00:10Z',
    message: { role: 'user', content: 'Operator answered the pending question: Which tree? A: Oak' },
  };
}

function writeFixture(records: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'pan-5028-seam-'));
  const path = join(dir, 'conv-5028.jsonl');
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n'), 'utf-8');
  return path;
}

describe('PAN-5028 seam: hook-denied AskUserQuestion reaches GET /api/needs-you and list_pending_input', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    listConversations.mockReturnValue([
      { name: '5028', tmuxSession: 'conv-5028', forkStatus: null, clearedToConvId: null, harness: 'claude-code', title: null, issueId: null },
    ]);
    feed._resetNeedsYouForTests();
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('GET /api/needs-you lists a conversation whose question the PAN-1520 hook denied', async () => {
    const path = writeFixture(deniedAuqRecords());
    tempDirs.push(join(path, '..'));
    deps.transcriptPath = path;

    const body = await localNeedsYou({ build: () => feed.buildNeedsYou(), snapshot: async () => ({ agents: [] }) });

    expect(body.conversations).toHaveLength(1);
    const conv = body.conversations[0] as {
      name: string;
      harness: string;
      pendingAskUserQuestion?: { toolUseId: string; questions: Array<{ options: Array<{ label: string }> }> };
    };
    expect(conv.name).toBe('5028');
    expect(conv.harness).toBe('claude-code');
    expect(conv.pendingAskUserQuestion?.toolUseId).toBe('toolu_5028');
    expect(conv.pendingAskUserQuestion?.questions[0].options.map((o) => o.label)).toEqual(['Oak', 'Pine']);
  });

  it('list_pending_input lists that conversation under this machine', async () => {
    const path = writeFixture(deniedAuqRecords());
    tempDirs.push(join(path, '..'));
    deps.transcriptPath = path;

    const body = await localNeedsYou({ build: () => feed.buildNeedsYou(), snapshot: async () => ({ agents: [] }) });

    const api = {
      async request(method: string, requestPath: string) {
        if (method === 'GET' && requestPath === '/api/needs-you') return { status: 200, json: body };
        return { status: 200, json: { machines: [] } }; // GET /api/fleet/needs-you: no linked machines
      },
    };
    const result = await listPendingInput.run({}, { api, scopes: ['read:conversations'], isAgent: false });
    const first = result.content[0];
    const parsed = JSON.parse(first && first.type === 'text' ? first.text : '{}') as {
      machines: Array<{ label: string; conversations: Array<{ name: string; pendingAskUserQuestion?: { toolUseId: string } }> }>;
    };

    expect(parsed.machines[0].label).toBe('this machine');
    expect(parsed.machines[0].conversations[0].pendingAskUserQuestion?.toolUseId).toBe('toolu_5028');
  });

  it('drops the conversation once the operator replies', async () => {
    const path = writeFixture([...deniedAuqRecords(), humanAnswerRecord()]);
    tempDirs.push(join(path, '..'));
    deps.transcriptPath = path;

    const body = await localNeedsYou({ build: () => feed.buildNeedsYou(), snapshot: async () => ({ agents: [] }) });

    expect(body.conversations).toEqual([]);
  });
});
