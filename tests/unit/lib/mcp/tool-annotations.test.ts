/**
 * PAN-4927 W-MCP1: every tool's `scope` and `audience`, and the structural
 * `hasAgentId` check both transports use to set `isAgent`.
 */
import { describe, expect, it } from 'vitest';

import { requiredScopeFor } from '../../../../src/dashboard/server/route-scopes.js';
import { ALL_TOOLS, hasAgentId } from '../../../../src/lib/mcp/server.js';
import { APPROVE_TOOLS } from '../../../../src/lib/mcp/tools-approve.js';
import { BROWSER_TOOLS } from '../../../../src/lib/mcp/tools-browser.js';
import { BROWSER_OBSERVE_TOOLS } from '../../../../src/lib/mcp/tools-browser-observe.js';
import { PR_LINK_TOOLS, PR_WATCH_TOOLS } from '../../../../src/lib/mcp/tools-pr.js';
import { READ_TOOLS } from '../../../../src/lib/mcp/tools-read.js';
import { SCHEDULE_TOOLS } from '../../../../src/lib/mcp/tools-schedule.js';
import { SELF_TOOLS } from '../../../../src/lib/mcp/tools-self.js';
import { SKILL_PACK_TOOLS } from '../../../../src/lib/mcp/tools-skill-packs.js';
import { WRITE_TOOLS } from '../../../../src/lib/mcp/tools-write.js';

const SINGLE_ROUTE_PATHS: Record<string, { method: string; path: string }> = {
  // PAN-6042: agent browser tools.
  browser_status: { method: 'GET', path: '/api/browser/agent/status' },
  browser_tabs: { method: 'GET', path: '/api/browser/agent/tabs' },
  browser_open: { method: 'POST', path: '/api/browser/agent/open' },
  browser_close: { method: 'POST', path: '/api/browser/agent/close' },
  browser_release: { method: 'POST', path: '/api/browser/agent/release' },
  browser_navigate: { method: 'POST', path: '/api/browser/agent/navigate' },
  browser_snapshot: { method: 'POST', path: '/api/browser/agent/snapshot' },
  browser_screenshot: { method: 'POST', path: '/api/browser/agent/screenshot' },
  browser_act: { method: 'POST', path: '/api/browser/agent/act' },
  browser_query: { method: 'POST', path: '/api/browser/agent/query' },
  browser_evaluate: { method: 'POST', path: '/api/browser/agent/evaluate' },
  browser_wait: { method: 'POST', path: '/api/browser/agent/wait' },
  browser_dialog: { method: 'POST', path: '/api/browser/agent/dialog' },
  browser_resize: { method: 'POST', path: '/api/browser/agent/resize' },
  browser_set_appearance: { method: 'POST', path: '/api/browser/agent/appearance' },
  // PAN-6043: agent browser observe and environment tools.
  browser_console: { method: 'POST', path: '/api/browser/agent/console' },
  browser_network: { method: 'POST', path: '/api/browser/agent/network' },
  browser_capture: { method: 'POST', path: '/api/browser/agent/capture' },
  browser_intercept: { method: 'POST', path: '/api/browser/agent/intercept' },
  browser_emulate: { method: 'POST', path: '/api/browser/agent/emulate' },
  browser_cookies: { method: 'POST', path: '/api/browser/agent/cookies' },
  browser_storage: { method: 'POST', path: '/api/browser/agent/storage' },
  browser_clipboard: { method: 'POST', path: '/api/browser/agent/clipboard' },
  browser_pdf: { method: 'POST', path: '/api/browser/agent/pdf' },
  browser_download: { method: 'POST', path: '/api/browser/agent/download' },
  browser_record: { method: 'POST', path: '/api/browser/agent/recording' },
  list_machines: { method: 'GET', path: '/api/fleet/machines' },
  get_plan_usage: { method: 'GET', path: '/api/plan-usage' },
  list_conversations: { method: 'GET', path: '/api/conversations' },
  search_conversations: { method: 'GET', path: '/api/palette/search' },
  read_conversation: { method: 'GET', path: '/api/conversations/conv-a/messages' },
  send_message: { method: 'POST', path: '/api/conversations/conv-a/message' },
  start_conversation: { method: 'POST', path: '/api/fleet/conversations' },
  start_worker: { method: 'POST', path: '/api/fleet/workers' },
  add_skills: { method: 'POST', path: '/api/conversations/conv-a/skills' },
  schedule_message: { method: 'POST', path: '/api/conversations/conv-a/scheduled-messages' },
  schedule_recurring: { method: 'POST', path: '/api/conversations/conv-a/schedules' },
  answer_permission: { method: 'POST', path: '/api/conversations/conv-a/permission' },
  answer_pane_choice: { method: 'POST', path: '/api/conversations/conv-a/pane-choice' },
  answer_codex_approval: { method: 'POST', path: '/api/conversations/conv-a/codex-approval' },
  answer_pi_ask: { method: 'POST', path: '/api/conversations/conv-a/pi-ask-answer' },
  answer_plan: { method: 'POST', path: '/api/conversations/conv-a/plan-action' },
  answer_agent_plan: { method: 'POST', path: '/api/agents/agent-pan-1/plan-action' },
  answer_agent_permission: { method: 'POST', path: '/api/agents/agent-pan-1/permissions/req-1/respond' },
  wait_job: { method: 'GET', path: '/api/self/jobs/abc/wait' },
  task_claim: { method: 'POST', path: '/api/self/tasks/claim' },
  task_done: { method: 'POST', path: '/api/self/tasks/done' },
  task_block: { method: 'POST', path: '/api/self/tasks/block' },
  done: { method: 'POST', path: '/api/self/done' },
  handoff: { method: 'POST', path: '/api/self/handoff' },
  worker_report: { method: 'POST', path: '/api/self/worker-report' },
  request_secret: { method: 'POST', path: '/api/self/secret-requests' },
  secret_wait: { method: 'GET', path: '/api/self/secret-requests/abc/wait' },
  link_pull_request: { method: 'POST', path: '/api/conversations/conv-a/pull-requests' },
  watch_pull_request: { method: 'POST', path: '/api/self/pull-request-watches' },
  list_pull_request_watches: { method: 'GET', path: '/api/self/pull-request-watches' },
  unwatch_pull_request: { method: 'DELETE', path: '/api/self/pull-request-watches/abc' },
  link_machine: { method: 'POST', path: '/api/self/machine-link-requests' },
  link_machine_wait: { method: 'GET', path: '/api/self/machine-link-requests/abc/wait' },
  memory_add: { method: 'POST', path: '/api/self/memory/facts' },
  memory_search: { method: 'POST', path: '/api/self/memory/search' },
  list_skill_packs: { method: 'GET', path: '/api/skills/packs/available' },
  preview_skill_pack: { method: 'POST', path: '/api/skills/packs/preview' },
  add_skill_pack: { method: 'POST', path: '/api/skills/packs' },
  set_skill_pack: { method: 'PUT', path: '/api/skills/overrides' },
};

describe('MCP tool annotations (PAN-4927 W-MCP1)', () => {
  it('every READ, WRITE, SCHEDULE, APPROVE and skill-pack tool declares audience: any, and every agent-only tool declares audience: agent', () => {
    for (const tool of [...READ_TOOLS, ...WRITE_TOOLS, ...SCHEDULE_TOOLS, ...PR_LINK_TOOLS, ...APPROVE_TOOLS, ...SKILL_PACK_TOOLS]) {
      expect(tool.audience, tool.name).toBe('any');
    }
    for (const tool of [...SELF_TOOLS, ...PR_WATCH_TOOLS, ...BROWSER_TOOLS, ...BROWSER_OBSERVE_TOOLS]) {
      expect(tool.audience, tool.name).toBe('agent');
    }
    expect(SELF_TOOLS.length).toBeGreaterThan(0);
  });

  it('each single-route tool\'s scope equals the route-scope table entry for its route', () => {
    for (const [name, route] of Object.entries(SINGLE_ROUTE_PATHS)) {
      const tool = ALL_TOOLS.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect(tool!.scope).toBe(requiredScopeFor(route.method, route.path));
    }
  });

  it('answer_question needs the approve scope', () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'answer_question');
    expect(tool).toBeDefined();
    expect(tool!.scope).toBe('approve');
  });

  it('list_scheduled, update_scheduled and delete_scheduled scopes match both routes each covers (PAN-4927 W-SCHED1)', () => {
    const listScheduled = ALL_TOOLS.find((t) => t.name === 'list_scheduled');
    expect(listScheduled!.scope).toBe(requiredScopeFor('GET', '/api/conversations/conv-a/scheduled-messages'));
    expect(listScheduled!.scope).toBe(requiredScopeFor('GET', '/api/conversations/conv-a/schedules'));

    const updateScheduled = ALL_TOOLS.find((t) => t.name === 'update_scheduled');
    expect(updateScheduled!.scope).toBe(requiredScopeFor('PATCH', '/api/conversations/conv-a/scheduled-messages/1'));
    expect(updateScheduled!.scope).toBe(requiredScopeFor('PATCH', '/api/conversations/conv-a/schedules/1'));

    const deleteScheduled = ALL_TOOLS.find((t) => t.name === 'delete_scheduled');
    expect(deleteScheduled!.scope).toBe(requiredScopeFor('DELETE', '/api/conversations/conv-a/scheduled-messages/1'));
    expect(deleteScheduled!.scope).toBe(requiredScopeFor('DELETE', '/api/conversations/conv-a/schedules/1'));
  });

  it('list_pending_input needs read:conversations, matching both GET /api/needs-you and GET /api/fleet/needs-you', () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'list_pending_input');
    expect(tool).toBeDefined();
    expect(tool!.scope).toBe('read:conversations');
    expect(requiredScopeFor('GET', '/api/needs-you')).toBe(tool!.scope);
    expect(requiredScopeFor('GET', '/api/fleet/needs-you')).toBe(tool!.scope);
  });

  it('hasAgentId is true only for a non-empty string agentId', () => {
    expect(hasAgentId({ kind: 'token', agentId: 'agent-pan-1' })).toBe(true);
    expect(hasAgentId({ kind: 'token' })).toBe(false);
    expect(hasAgentId({ agentId: '' })).toBe(false);
    expect(hasAgentId({ agentId: 42 })).toBe(false);
  });
});
