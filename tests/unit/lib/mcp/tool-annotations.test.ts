/**
 * PAN-4927 W-MCP1: every tool's `scope` and `audience`, and the structural
 * `hasAgentId` check both transports use to set `isAgent`. PAN-6237: the
 * titles and scope-derived hints tools/list carries. PAN-6244: the explicit
 * openWorldHint on every tool.
 */
import { describe, expect, it } from 'vitest';

import { requiredScopeFor } from '../../../../src/dashboard/server/route-scopes.js';
import { ALL_TOOLS, hasAgentId } from '../../../../src/lib/mcp/server.js';
import { toolHints } from '../../../../src/lib/mcp/tool.js';
import { APPROVE_TOOLS } from '../../../../src/lib/mcp/tools-approve.js';
import { BROWSER_TOOLS } from '../../../../src/lib/mcp/tools-browser.js';
import { BROWSER_OBSERVE_TOOLS } from '../../../../src/lib/mcp/tools-browser-observe.js';
import { OWN_RULE_TOOLS } from '../../../../src/lib/mcp/tools-bot-rules.js';
import { BOT_TASK_TOOLS } from '../../../../src/lib/mcp/tools-bot-tasks.js';
import { CHAT_TOOLS } from '../../../../src/lib/mcp/tools-chat.js';
import { DELEGATE_TOOLS } from '../../../../src/lib/mcp/tools-delegate.js';
import { LANE_TOOLS } from '../../../../src/lib/mcp/tools-lanes.js';
import { ORDER_TOOLS } from '../../../../src/lib/mcp/tools-orders.js';
import { PR_LINK_TOOLS, PR_WATCH_TOOLS } from '../../../../src/lib/mcp/tools-pr.js';
import { PLAYBOOK_TOOLS } from '../../../../src/lib/mcp/tools-playbooks.js';
import { READ_TOOLS } from '../../../../src/lib/mcp/tools-read.js';
import { SCHEDULE_TOOLS } from '../../../../src/lib/mcp/tools-schedule.js';
import { SELF_TOOLS } from '../../../../src/lib/mcp/tools-self.js';
import { SIGN_IN_TOOLS } from '../../../../src/lib/mcp/tools-sign-in.js';
import { SKILL_PACK_TOOLS } from '../../../../src/lib/mcp/tools-skill-packs.js';
import { WRITE_TOOLS } from '../../../../src/lib/mcp/tools-write.js';
import { connectClient, fakeApi } from './harness.js';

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
  browser_annotations: { method: 'GET', path: '/api/browser/agent/notes' },
  browser_dev_servers: { method: 'GET', path: '/api/browser/dev-servers' },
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
  // PAN-7797: the sign-in tools.
  request_sign_in: { method: 'POST', path: '/api/browser/agent/sign-in' },
  sign_in_wait: { method: 'GET', path: '/api/browser/agent/sign-in/abc/wait' },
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
  ask_operator: { method: 'POST', path: '/api/questions' },
  resolve_question: { method: 'POST', path: '/api/questions/abc/resolve' },
  request_secret: { method: 'POST', path: '/api/self/secret-requests' },
  secret_wait: { method: 'GET', path: '/api/self/secret-requests/abc/wait' },
  link_pull_request: { method: 'POST', path: '/api/conversations/conv-a/pull-requests' },
  watch_pull_request: { method: 'POST', path: '/api/self/pull-request-watches' },
  list_pull_request_watches: { method: 'GET', path: '/api/self/pull-request-watches' },
  unwatch_pull_request: { method: 'DELETE', path: '/api/self/pull-request-watches/abc' },
  attach_chat_files: { method: 'POST', path: '/api/self/chat-answer-files' },
  prepare_chat_message: { method: 'POST', path: '/api/self/chat-messages' },
  link_machine: { method: 'POST', path: '/api/self/machine-link-requests' },
  link_machine_wait: { method: 'GET', path: '/api/self/machine-link-requests/abc/wait' },
  memory_add: { method: 'POST', path: '/api/self/memory/facts' },
  memory_search: { method: 'POST', path: '/api/self/memory/search' },
  list_skill_packs: { method: 'GET', path: '/api/skills/packs/available' },
  preview_skill_pack: { method: 'POST', path: '/api/skills/packs/preview' },
  add_skill_pack: { method: 'POST', path: '/api/skills/packs' },
  set_skill_pack: { method: 'PUT', path: '/api/skills/overrides' },
  // PAN-6363: bot task tools.
  send_bot_task: { method: 'POST', path: '/api/bot-tasks' },
  list_bot_tasks: { method: 'GET', path: '/api/bot-tasks/inbox' },
  list_agents: { method: 'GET', path: '/api/agent-directory/targets' },
  match_capability: { method: 'GET', path: '/api/agent-directory/match' },
  // PAN-8214: the playbook tools.
  list_playbooks: { method: 'GET', path: '/api/playbooks' },
  preview_playbook: { method: 'POST', path: '/api/playbooks/preview' },
  start_playbook: { method: 'POST', path: '/api/playbooks/runs' },
  playbook_wait: { method: 'GET', path: '/api/playbooks/runs/pbr_1/wait' },
  playbook_control: { method: 'POST', path: '/api/playbooks/runs/pbr_1/retry' },
  list_bots: { method: 'GET', path: '/api/managed-bots' },
  claim_bot_task: { method: 'POST', path: '/api/bot-tasks/bt_0123456789abcdef/claim' },
  report_bot_task: { method: 'POST', path: '/api/bot-tasks/bt_0123456789abcdef/report' },
  list_bot_abilities: { method: 'GET', path: '/api/managed-bots/abilities' },
  read_bot_skill: { method: 'GET', path: '/api/managed-bots/abilities/skill' },
  use_connected_tool: { method: 'POST', path: '/api/managed-bots/effects' },
  ask_for_account: { method: 'POST', path: '/api/managed-bots/effects' },
  send_bot_file: { method: 'POST', path: '/api/managed-bots/effects' },
  suggest_bot_note: { method: 'POST', path: '/api/managed-bots/suggestions' },
  list_bot_items: { method: 'GET', path: '/api/managed-bots/items' },
  add_bot_item: { method: 'POST', path: '/api/managed-bots/me/items' },
  update_bot_item: { method: 'POST', path: '/api/managed-bots/items/mbi_1/state' },
  start_bot_issue: { method: 'POST', path: '/api/managed-bots/effects' },
  start_bot_workers: { method: 'POST', path: '/api/managed-bots/effects' },
  read_bot_work: { method: 'GET', path: '/api/managed-bots/work' },
  ask_bot: { method: 'POST', path: '/api/managed-bots/handoffs' },
  read_bot_questions: { method: 'GET', path: '/api/managed-bots/handoffs' },
  read_specialist_report: { method: 'GET', path: '/api/managed-bots/specialist' },
  // PAN-8192: the rules of managed bots.
  list_bot_rules: { method: 'GET', path: '/api/managed-bots/rules' },
  save_bot_rule: { method: 'POST', path: '/api/managed-bots/mb_1/rules' },
  change_bot_rule: { method: 'POST', path: '/api/managed-bots/rules/mbr_1/change' },
  list_my_rules: { method: 'GET', path: '/api/managed-bots/rules' },
  propose_rule: { method: 'POST', path: '/api/managed-bots/me/rules' },
  pause_my_rule: { method: 'POST', path: '/api/managed-bots/rules/mbr_1/change' },
};

describe('MCP tool annotations (PAN-4927 W-MCP1)', () => {
  it('every READ, WRITE, SCHEDULE, APPROVE and skill-pack tool declares audience: any, and every agent-only tool declares audience: agent', () => {
    for (const tool of [...READ_TOOLS, ...WRITE_TOOLS, ...SCHEDULE_TOOLS, ...PR_LINK_TOOLS, ...APPROVE_TOOLS, ...SKILL_PACK_TOOLS]) {
      expect(tool.audience, tool.name).toBe('any');
    }
    for (const tool of [...SELF_TOOLS, ...PR_WATCH_TOOLS, ...CHAT_TOOLS, ...BROWSER_TOOLS, ...BROWSER_OBSERVE_TOOLS, ...SIGN_IN_TOOLS]) {
      expect(tool.audience, tool.name).toBe('agent');
    }
    expect(SELF_TOOLS.length).toBeGreaterThan(0);
    expect(OWN_RULE_TOOLS.map((tool) => [tool.name, tool.audience])).toEqual([['list_my_rules', 'managed-bot'], ['propose_rule', 'managed-bot'], ['pause_my_rule', 'managed-bot']]);
    // PAN-6363 D-11: the sender tool is for agents, the inbox tools for bots.
    expect(Object.fromEntries(BOT_TASK_TOOLS.map((tool) => [tool.name, tool.audience]))).toEqual({
      send_bot_task: 'agent', list_bots: 'any', list_bot_tasks: 'bot', claim_bot_task: 'bot', report_bot_task: 'bot',
      // PAN-8189: for the session of a managed bot.
      list_bot_abilities: 'managed-bot', read_bot_skill: 'managed-bot', use_connected_tool: 'managed-bot', ask_for_account: 'managed-bot', send_bot_file: 'managed-bot', suggest_bot_note: 'managed-bot',
      list_bot_items: 'managed-bot', add_bot_item: 'managed-bot', update_bot_item: 'managed-bot',
      start_bot_issue: 'managed-bot', start_bot_workers: 'managed-bot', read_bot_work: 'managed-bot', ask_bot: 'managed-bot', read_bot_questions: 'managed-bot', read_specialist_report: 'managed-bot',
    });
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

/** PAN-6237 PRD "Tool title table": the exact title each tool carries. */
const EXPECTED_TITLES: Record<string, string> = {
  list_machines: 'List machines',
  list_conversations: 'List conversations',
  search_conversations: 'Search conversations',
  read_conversation: 'Read conversation',
  get_plan_usage: 'Get plan usage',
  send_message: 'Send message to conversation',
  start_conversation: 'Start conversation',
  start_worker: 'Start worker agent',
  start_issue: 'Start issue work',
  stop_conversation: 'Stop conversation',
  resume_conversation: 'Resume conversation',
  interrupt_conversation: 'Interrupt conversation turn',
  archive_conversation: 'Archive conversation',
  unarchive_conversation: 'Unarchive conversation',
  add_skills: 'Add skills to conversation',
  schedule_message: 'Schedule message after limit reset',
  schedule_recurring: 'Create recurring schedule',
  list_scheduled: 'List scheduled messages',
  update_scheduled: 'Update scheduled item',
  delete_scheduled: 'Delete scheduled item',
  link_pull_request: 'Link pull request',
  watch_pull_request: 'Watch pull request',
  list_pull_request_watches: 'List pull request watches',
  unwatch_pull_request: 'Stop watching pull request',
  attach_chat_files: 'Attach chat files',
  prepare_chat_message: 'Prepare a chat message',
  list_pending_input: 'List pending input',
  answer_question: 'Answer question',
  answer_permission: 'Answer permission prompt',
  answer_pane_choice: 'Choose menu option',
  answer_codex_approval: 'Answer Codex approval',
  answer_pi_ask: 'Answer Pi question',
  answer_plan: 'Approve or reject plan',
  answer_agent_plan: 'Approve or reject agent plan',
  answer_agent_permission: 'Answer agent permission request',
  list_order_books: 'List order books',
  get_order_book: 'Get order book',
  list_order_book_candidates: 'List order book candidates',
  preview_order_book_brief: 'Preview order book brief',
  create_order_book: 'Create order book',
  update_order_book: 'Update order book',
  add_order_book_issues: 'Add issues to order book',
  add_order_book_epic: 'Add epic to order book',
  update_order_book_issue: 'Update order book issue',
  remove_order_book_issue: 'Remove issue from order book',
  start_order_book: 'Start order book',
  list_skill_packs: 'List skill packs',
  preview_skill_pack: 'Preview skill pack',
  add_skill_pack: 'Add skill pack',
  set_skill_pack: 'Set skill pack state',
  wait_job: 'Wait for job',
  task_claim: 'Claim checklist item',
  task_done: 'Mark checklist items done',
  task_block: 'Mark checklist item blocked',
  done: 'Signal work complete',
  handoff: 'Hand off conversation',
  worker_report: 'Record worker report',
  ask_operator: 'Ask the operator',
  resolve_question: 'Close a question',
  request_secret: 'Request secret',
  secret_wait: 'Wait for secret',
  request_sign_in: 'Request sign-in',
  sign_in_wait: 'Wait for sign-in',
  link_machine: 'Request machine link',
  link_machine_wait: 'Wait for machine link',
  memory_add: 'Add memory fact',
  memory_search: 'Search memory',
  delegate_task: 'Delegate task to worker',
  task_wait: 'Wait for worker report',
  list_workers: 'List workers',
  task_status: 'Get worker status',
  task_cancel: 'Cancel worker',
  lane_start: 'Start lane',
  lane_status: 'Get lane status',
  lane_stop: 'Stop lane',
  lane_wait: 'Wait for lane report',
  lane_report: 'File lane report',
  browser_status: 'Browser status',
  browser_tabs: 'List browser tabs',
  browser_annotations: 'Read unsent browser notes',
  browser_dev_servers: 'List dev servers',
  browser_open: 'Open browser page',
  browser_close: 'Close browser tab',
  browser_release: 'Release browser tab',
  browser_navigate: 'Navigate browser',
  browser_snapshot: 'Read browser page',
  browser_screenshot: 'Screenshot browser page',
  browser_act: 'Act on browser page',
  browser_query: 'Query browser page',
  browser_evaluate: 'Run JavaScript in page',
  browser_wait: 'Wait for browser condition',
  browser_dialog: 'Answer browser dialog',
  browser_resize: 'Resize browser viewport',
  browser_set_appearance: 'Set browser color scheme',
  // PAN-6043: agent browser observe and environment tools.
  browser_console: 'Read browser console',
  browser_network: 'Read browser network requests',
  browser_capture: 'Capture browser network traffic',
  browser_intercept: 'Change browser request handling',
  browser_emulate: 'Emulate browser environment',
  browser_cookies: 'Read or change browser cookies',
  browser_storage: 'Read or change page storage',
  browser_clipboard: 'Use browser clipboard',
  browser_pdf: 'Save page as PDF',
  browser_download: 'Download file from page',
  browser_record: 'Record browser tab',
  // PAN-6363: bot task tools.
  send_bot_task: 'Send task to bot',
  list_bot_tasks: 'List my Overdeck tasks',
  list_agents: 'List agents by capability',
  match_capability: 'Match capabilities',
  list_playbooks: 'List playbooks',
  preview_playbook: 'Preview a playbook',
  start_playbook: 'Start a playbook',
  playbook_wait: 'Wait for a playbook',
  playbook_control: 'Retry or cancel a playbook',
  list_bots: 'List bots',
  claim_bot_task: 'Claim an Overdeck task',
  report_bot_task: 'Report an Overdeck task',
  // PAN-8189: tools of a managed bot.
  list_bot_abilities: 'List what I can use',
  read_bot_skill: 'Read one of my skills',
  use_connected_tool: 'Use a connected tool',
  ask_for_account: 'Ask for an account',
  send_bot_file: 'Ask to post a file',
  suggest_bot_note: 'Suggest a note',
  list_bot_items: 'List my items',
  add_bot_item: 'Add an item',
  update_bot_item: 'Update an item',
  start_bot_issue: 'Ask to start an issue',
  start_bot_workers: 'Ask for workers',
  read_bot_work: 'Read the work of this chat',
  ask_bot: 'Ask another bot',
  read_bot_questions: 'Read what you asked other bots',
  read_specialist_report: 'Read my specialist report',
  // PAN-8192
  list_bot_rules: 'List bot rules',
  save_bot_rule: 'Save bot rule',
  change_bot_rule: 'Change bot rule',
};

describe('tools/list titles and hints (PAN-6237)', () => {
  const ALL_SCOPES = ['read:state', 'read:conversations', 'tell', 'operate', 'approve'];

  async function listAll() {
    // An agent and a bot context at once, and a managed bot, which lists only its own. So every audience is listed.
    const client = await connectClient(fakeApi({}), ALL_SCOPES, true, undefined, false, true);
    const managed = await connectClient(fakeApi({}), ALL_SCOPES, true, undefined, true, false, true);
    return [...(await client.listTools()).tools, ...(await managed.listTools()).tools];
  }

  it('list_conversations is read-only and send_message may modify data', async () => {
    const tools = await listAll();
    const list = tools.find((t) => t.name === 'list_conversations');
    expect(list?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const send = tools.find((t) => t.name === 'send_message');
    expect(send?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it('lists every tool, each with hints that follow its scope', async () => {
    const tools = await listAll();
    expect(tools).toHaveLength(ALL_TOOLS.length);
    for (const listed of tools) {
      const tool = ALL_TOOLS.find((t) => t.name === listed.name);
      expect(tool, listed.name).toBeDefined();
      expect(listed.annotations?.readOnlyHint, listed.name).toBe(tool!.scope.startsWith('read:'));
      expect(listed.annotations?.destructiveHint, listed.name).toBe(!listed.annotations?.readOnlyHint);
    }
  });

  it('marks claim_bot_task and report_bot_task as writes and list_bot_tasks as read-only (PAN-6363 D-10)', async () => {
    const tools = await listAll();
    expect(tools.find((t) => t.name === 'list_bot_tasks')?.annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.find((t) => t.name === 'claim_bot_task')?.annotations).toMatchObject({ readOnlyHint: false });
    expect(tools.find((t) => t.name === 'report_bot_task')?.annotations).toMatchObject({ readOnlyHint: false });
  });

  it('emits a set title both top-level and in annotations.title', async () => {
    const titled = [{ ...ALL_TOOLS.find((t) => t.name === 'list_machines')!, title: 'List machines' }];
    const client = await connectClient(fakeApi({}), ALL_SCOPES, true, titled);
    const [listed] = (await client.listTools()).tools;
    expect(listed?.title).toBe('List machines');
    expect(listed?.annotations?.title).toBe('List machines');
  });

  it('toolHints marks read scopes read-only and every other scope destructive', () => {
    expect(toolHints('read:state')).toEqual({ readOnlyHint: true, destructiveHint: false });
    expect(toolHints('read:conversations')).toEqual({ readOnlyHint: true, destructiveHint: false });
    expect(toolHints('tell')).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(toolHints('operate')).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(toolHints('approve')).toEqual({ readOnlyHint: false, destructiveHint: true });
  });

  it('list_conversations, send_message and stop_conversation carry their titles through listTools', async () => {
    const tools = await listAll();
    expect(tools.find((t) => t.name === 'send_message')?.title).toBe('Send message to conversation');
    expect(tools.find((t) => t.name === 'list_conversations')?.title).toBe('List conversations');
    expect(tools.find((t) => t.name === 'stop_conversation')?.title).toBe('Stop conversation');
  });

  it.each([
    ['READ_TOOLS', READ_TOOLS],
    ['WRITE_TOOLS', WRITE_TOOLS],
    ['SCHEDULE_TOOLS', SCHEDULE_TOOLS],
    ['PR_LINK_TOOLS', PR_LINK_TOOLS],
    ['PR_WATCH_TOOLS', PR_WATCH_TOOLS],
    ['APPROVE_TOOLS', APPROVE_TOOLS],
    ['ORDER_TOOLS', ORDER_TOOLS],
    ['SKILL_PACK_TOOLS', SKILL_PACK_TOOLS],
    ['SELF_TOOLS', SELF_TOOLS],
    ['DELEGATE_TOOLS', DELEGATE_TOOLS],
    ['LANE_TOOLS', LANE_TOOLS],
    ['BROWSER_TOOLS', BROWSER_TOOLS],
    ['BROWSER_OBSERVE_TOOLS', BROWSER_OBSERVE_TOOLS],
    ['BOT_TASK_TOOLS', BOT_TASK_TOOLS],
    ['SIGN_IN_TOOLS', SIGN_IN_TOOLS],
    ['PLAYBOOK_TOOLS', PLAYBOOK_TOOLS],
  ] as const)('every tool in %s has its PRD-table title', async (_group, group) => {
    const listed = new Map((await listAll()).map((t) => [t.name, t]));
    expect(group.length).toBeGreaterThan(0);
    for (const tool of group) {
      expect(EXPECTED_TITLES[tool.name], tool.name).toBeDefined();
      expect(tool.title, tool.name).toBe(EXPECTED_TITLES[tool.name]);
      expect(listed.get(tool.name)?.title, tool.name).toBe(EXPECTED_TITLES[tool.name]);
      expect(listed.get(tool.name)?.annotations?.title, tool.name).toBe(EXPECTED_TITLES[tool.name]);
    }
  });

  it('every tool has a unique, non-empty title of at most 40 characters and a name of at most 64', () => {
    const titles = new Set<string>();
    for (const tool of ALL_TOOLS) {
      expect(tool.title.trim().length, tool.name).toBeGreaterThan(0);
      expect(tool.title.length, tool.name).toBeLessThanOrEqual(40);
      expect(titles.has(tool.title), `${tool.name}: duplicate title ${tool.title}`).toBe(false);
      titles.add(tool.title);
      expect(tool.name.length, tool.name).toBeLessThanOrEqual(64);
    }
  });

  it('every listed tool carries a title and boolean readOnlyHint, destructiveHint and openWorldHint', async () => {
    const tools = await listAll();
    expect(tools).toHaveLength(ALL_TOOLS.length);
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.annotations?.title, tool.name).toBe(tool.title);
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe('boolean');
      expect(typeof tool.annotations?.destructiveHint, tool.name).toBe('boolean');
      expect(typeof tool.annotations?.openWorldHint, tool.name).toBe('boolean');
    }
  });
});

describe('openWorldHint (PAN-6244)', () => {
  const ALL_SCOPES = ['read:state', 'read:conversations', 'tell', 'operate', 'approve'];

  it('openWorld is true exactly on the tools whose name starts with browser_ and on use_connected_tool', () => {
    expect(ALL_TOOLS.some((t) => t.name === 'browser_extensions')).toBe(true);
    for (const tool of ALL_TOOLS) {
      expect(tool.openWorld, tool.name).toBe(tool.name.startsWith('browser_') || tool.name === 'use_connected_tool' ? true : undefined);
    }
  });

  it('tools/list marks browser_navigate open world and list_conversations not', async () => {
    const client = await connectClient(fakeApi({}), ALL_SCOPES, true);
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === 'browser_navigate')?.annotations?.openWorldHint).toBe(true);
    expect(tools.find((t) => t.name === 'list_conversations')?.annotations?.openWorldHint).toBe(false);
  });
});
