/**
 * PAN-6304 WI-4: a behavioural guard that `fencedForIsolated` keeps matching the real fence, so a
 * later tool addition cannot drift the marker away from what `isolatedAgentFence` actually
 * refuses. Drives every audience-any, non-approve tool's real `run()` with a recording fake
 * `DashboardApi`, for an isolated conversation-kind caller `lane-a`, then judges each recorded
 * request with the real fence: a `fencedForIsolated` tool must have every request fenced, an
 * unmarked one must have at least one unfenced request.
 */
import { describe, expect, it } from 'vitest';

import { INSTRUCTION_TOOL_NAMES } from '../../../lib/mcp/agent-instructions.js';
import type { DashboardApi, DashboardApiMethod, DashboardApiResponse } from '../../../lib/mcp/dashboard-api.js';
import { ALL_TOOLS } from '../../../lib/mcp/server.js';
import type { McpToolContext, OverdeckTool } from '../../../lib/mcp/tool.js';
import { isolatedAgentFence, type FenceConversationFacts, type IsolatedFenceDeps } from '../isolated-agent-fence.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';

const CALLER_NAME = 'lane-a';

const CALLER: DashboardCredential = {
  kind: 'token',
  tokenId: 't1',
  scopes: ['read:events', 'read:state', 'read:conversations', 'tell', 'operate'],
  agentId: CALLER_NAME,
  agentKind: 'conversation',
  role: 'worker',
};

const LANE_A: FenceConversationFacts = { name: CALLER_NAME, tmuxSession: `conv-${CALLER_NAME}`, issueId: null, parentName: null };

function fenceDeps(): IsolatedFenceDeps {
  return {
    agent: () => null,
    conversation: (name) => (name === CALLER_NAME ? LANE_A : null),
    isolationEnabled: () => true,
  };
}

interface RecordedRequest {
  method: DashboardApiMethod;
  pathname: string;
}

interface Case {
  args: Record<string, unknown>;
  status?: number;
}

const NON_APPROVE_ANY_TOOLS = ALL_TOOLS.filter((tool) => tool.audience === 'any' && tool.scope !== 'approve');

/** One (or, for the PRD's named branches, two) case per audience-any, non-approve tool in ALL_TOOLS; every `conversation` argument names the caller's own conversation, `lane-a`. */
const CASES: Record<string, Case[]> = {
  list_machines: [{ args: {} }],
  list_conversations: [{ args: {} }],
  search_conversations: [{ args: { query: 'x' } }],
  read_conversation: [{ args: { conversation: CALLER_NAME } }],
  get_plan_usage: [{ args: {} }],
  list_agents: [{ args: {} }, { args: { capabilities: ['mobile-qa'], host: 'desk', available: true } }],
  match_capability: [{ args: { task: 'review', capabilities: ['mobile-qa'] } }],
  list_playbooks: [{ args: {} }, { args: { issueId: 'PAN-1' } }],
  preview_playbook: [{ args: { playbook: 'x' } }],
  start_playbook: [{ args: { playbook: 'x' } }],
  playbook_wait: [{ args: { runId: 'pbr_1' } }],
  playbook_control: [{ args: { runId: 'pbr_1', action: 'retry' } }, { args: { runId: 'pbr_1', action: 'cancel' } }],
  list_bots: [{ args: {} }],
  list_bot_rules: [{ args: {} }, { args: { rule: 'mbr_1' } }],
  save_bot_rule: [{ args: { bot: 'mb_1', name: 'x', preview: true } }, { args: { bot: 'mb_1', name: 'x', operationId: 'o' } }, { args: { bot: 'mb_1', rule: 'mbr_1', version: 1, operationId: 'o' } }],
  change_bot_rule: [{ args: { rule: 'mbr_1', action: 'pause', version: 1, operationId: 'o' } }],
  send_message: [{ args: { conversation: CALLER_NAME, message: 'hi' } }],
  start_conversation: [{ args: { message: 'hi' } }],
  start_worker: [{ args: { issueId: 'PAN-1', prompt: 'do it' } }],
  start_issue: [
    { args: { issueId: 'PAN-1' }, status: 200 },
    { args: { issueId: 'PAN-1' }, status: 422 },
  ],
  stop_conversation: [{ args: { conversation: CALLER_NAME } }],
  resume_conversation: [{ args: { conversation: CALLER_NAME } }],
  interrupt_conversation: [{ args: { conversation: CALLER_NAME } }],
  archive_conversation: [{ args: { conversation: CALLER_NAME } }],
  unarchive_conversation: [{ args: { conversation: CALLER_NAME } }],
  add_skills: [{ args: {} }, { args: { conversation: CALLER_NAME } }],
  schedule_message: [{ args: { conversation: CALLER_NAME, message: 'hi' } }],
  schedule_recurring: [{ args: { conversation: CALLER_NAME, prompt: 'p', cron: '0 9 * * 1-5' } }],
  list_scheduled: [{ args: { conversation: CALLER_NAME } }],
  update_scheduled: [
    { args: { conversation: CALLER_NAME, kind: 'once', id: 1, message: 'hi' } },
    { args: { conversation: CALLER_NAME, kind: 'recurring', id: 1, prompt: 'p' } },
  ],
  delete_scheduled: [
    { args: { conversation: CALLER_NAME, kind: 'once', id: 1 } },
    { args: { conversation: CALLER_NAME, kind: 'recurring', id: 1 } },
  ],
  link_pull_request: [
    { args: { ref: '#1', conversation: CALLER_NAME } },
    { args: { ref: '#1' } },
  ],
  list_pending_input: [{ args: {} }],
  list_order_books: [{ args: {} }],
  get_order_book: [{ args: { book: 'b1' } }],
  list_order_book_candidates: [{ args: {} }],
  preview_order_book_brief: [{ args: { book: 'b1' } }],
  create_order_book: [{ args: { name: 'b1' } }],
  update_order_book: [{ args: { book: 'b1', name: 'new-name' } }],
  add_order_book_issues: [{ args: { book: 'b1', issues: ['PAN-1'] } }],
  add_order_book_epic: [{ args: { epic: 'PAN-1', dryRun: true } }],
  update_order_book_issue: [{ args: { book: 'b1', issue: 'PAN-1', order: 1 } }],
  remove_order_book_issue: [{ args: { book: 'b1', issue: 'PAN-1' } }],
  start_order_book: [
    { args: { book: 'b1' }, status: 200 },
    { args: { book: 'b1' }, status: 422 },
  ],
  list_skill_packs: [{ args: {} }],
  preview_skill_pack: [{ args: { id: 'remotion' } }],
  add_skill_pack: [{ args: { id: 'remotion', commit: 'a'.repeat(40) } }],
  set_skill_pack: [{ args: { pack: 'remotion', state: 'on' } }],
};

/** Run `tool` once with `args`, against a fake API that answers every call with `status` and `{}` and records the method and query-stripped pathname of each request it receives. */
async function recordRequests(tool: OverdeckTool, args: Record<string, unknown>, status: number): Promise<RecordedRequest[]> {
  const calls: RecordedRequest[] = [];
  const api: DashboardApi = {
    async request(method, path): Promise<DashboardApiResponse> {
      calls.push({ method, pathname: path.split('?')[0] ?? path });
      return { status, json: {} };
    },
  };
  const ctx: McpToolContext = { api, scopes: ['read:events', 'read:state', 'read:conversations', 'tell', 'operate'], isAgent: true };
  await tool.run(args, ctx);
  return calls;
}

describe('fencedForIsolated matches the real fence (PAN-6304 WI-4)', () => {
  it('CASES has a non-empty case list for every audience-any, non-approve tool, and no other key', () => {
    const toolNames = NON_APPROVE_ANY_TOOLS.map((tool) => tool.name).sort();
    expect(Object.keys(CASES).sort()).toEqual(toolNames);
    for (const name of toolNames) expect(CASES[name]!.length, name).toBeGreaterThan(0);
  });

  it("carries the PRD's named two-case branches", () => {
    for (const name of ['add_skills', 'link_pull_request', 'update_scheduled', 'delete_scheduled', 'start_issue', 'start_order_book']) {
      expect(CASES[name]!.length, name).toBe(2);
    }
  });

  for (const tool of NON_APPROVE_ANY_TOOLS) {
    it(`judges every ${tool.name} request against the real fence`, async () => {
      const cases = CASES[tool.name];
      expect(cases, `no CASES entry for ${tool.name}`).toBeDefined();
      expect(cases!.length, `empty CASES list for ${tool.name}`).toBeGreaterThan(0);
      const deps = fenceDeps();
      let sawUnfenced = false;
      for (const [caseIndex, testCase] of cases!.entries()) {
        const requests = await recordRequests(tool, testCase.args, testCase.status ?? 200);
        expect(requests.length, `${tool.name} case ${caseIndex} recorded no dashboard request`).toBeGreaterThan(0);
        for (const request of requests) {
          const fenced = isolatedAgentFence(CALLER, request.method, request.pathname, deps) !== null;
          if (!fenced) sawUnfenced = true;
          if (tool.fencedForIsolated) {
            expect(fenced, `${tool.name} case ${caseIndex} ${request.method} ${request.pathname} was not fenced`).toBe(true);
          }
        }
      }
      if (!tool.fencedForIsolated) {
        expect(sawUnfenced, `${tool.name}: every request in every case was fenced`).toBe(true);
      }
    });
  }

  it('fences no tool the MCP instructions tell an agent to use', () => {
    for (const name of INSTRUCTION_TOOL_NAMES) {
      const tool = ALL_TOOLS.find((candidate) => candidate.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.fencedForIsolated, name).not.toBe(true);
    }
  });
});
