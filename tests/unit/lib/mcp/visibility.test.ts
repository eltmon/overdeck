/**
 * PAN-4927 W-MCP1: `tools/list` and `tools/call` show only a caller's visible
 * tools (scope and audience, D-14); a hidden tool answers like an unknown one.
 * PAN-6304: a tool marked `fencedForIsolated` is also dropped for an isolated
 * caller, because every route it calls always answers 403 for one.
 */
import { describe, expect, it } from 'vitest';

import { AGENT_TOKEN_SCOPES } from '../../../../src/lib/mcp/agent-token.js';
import { jsonResult, type OverdeckTool } from '../../../../src/lib/mcp/tool.js';
import { ALL_TOOLS } from '../../../../src/lib/mcp/server.js';
import { callTool, connectClient, fakeApi, resultJson, resultText } from './harness.js';

const FENCED_FOR_ISOLATED_TOOLS = [
  'list_bot_rules', 'save_bot_rule', 'change_bot_rule', // PAN-8192
  'search_conversations',
  'list_pending_input',
  'start_conversation',
  'start_worker',
  'start_issue',
  'create_order_book',
  'update_order_book',
  'add_order_book_issues',
  'add_order_book_epic',
  'update_order_book_issue',
  'remove_order_book_issue',
  'start_order_book',
  'preview_skill_pack',
  'add_skill_pack',
  'set_skill_pack',
  // PAN-6363 D-4: a bot task is an outbound data channel; the fence refuses an isolated sender.
  'send_bot_task',
  // PAN-8186: the bot directory is not on the isolated read allow-list.
  'list_bots',
];

const agentProbe: OverdeckTool = {
  name: 'agent_probe',
  title: 'Agent probe',
  description: 'probe',
  inputSchema: { type: 'object', properties: {} },
  scope: 'read:state',
  audience: 'agent',
  async run() {
    return jsonResult({ ok: true });
  },
};

describe('MCP tool visibility (PAN-4927 W-MCP1)', () => {
  it('a read:state-only token sees list_machines, the order-book read tools and list_skill_packs', async () => {
    const client = await connectClient(fakeApi({}), ['read:state']);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['list_machines', 'get_plan_usage', 'list_bots', 'list_bot_rules', 'list_order_books', 'get_order_book', 'list_order_book_candidates', 'preview_order_book_brief', 'list_skill_packs', 'list_agents', 'match_capability', 'list_playbooks', 'preview_playbook', 'playbook_wait']);
  });

  it('read:state, read:conversations and operate see every tool but the approve tools', async () => {
    const client = await connectClient(fakeApi({}), ['read:state', 'read:conversations', 'operate']);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).not.toContain('answer_question');
    expect(tools.map((tool) => tool.name)).not.toContain('answer_permission');
    expect(tools.map((tool) => tool.name)).not.toContain('wait_job');
    expect(tools.map((tool) => tool.name)).toEqual(
      ALL_TOOLS.filter((tool) => tool.audience === 'any' && tool.scope !== 'approve').map((tool) => tool.name),
    );
  });

  it('adding approve lists every audience: any tool in ALL_TOOLS order', async () => {
    const client = await connectClient(fakeApi({}), ['read:state', 'read:conversations', 'operate', 'approve']);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(ALL_TOOLS.filter((tool) => tool.audience === 'any').map((tool) => tool.name));
  });

  it('a read:state agent token also sees wait_job, secret_wait, memory_search and list_pull_request_watches', async () => {
    const client = await connectClient(fakeApi({}), ['read:state'], true);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(ALL_TOOLS.filter((tool) => tool.scope === 'read:state' && (tool.audience === 'any' || tool.audience === 'agent')).map((tool) => tool.name));
    expect(names).toContain('list_machines');
    expect(names).toContain('wait_job');
    expect(names).toContain('secret_wait');
    expect(names).toContain('list_pull_request_watches');
    expect(names).toContain('memory_search');
  });

  it('an audience: agent tool is hidden from a non-agent token and visible to an agent token', async () => {
    const tools = [...ALL_TOOLS, agentProbe];
    const api = fakeApi({});

    const humanClient = await connectClient(api, ['read:state'], false, tools);
    const humanList = await humanClient.listTools();
    expect(humanList.tools.map((t) => t.name)).not.toContain('agent_probe');
    const humanCall = await callTool(humanClient, 'agent_probe');
    expect(humanCall.isError).toBe(true);
    expect(resultText(humanCall)).toBe('Unknown tool agent_probe');

    const agentClient = await connectClient(api, ['read:state'], true, tools);
    const agentList = await agentClient.listTools();
    expect(agentList.tools.map((t) => t.name)).toContain('agent_probe');
    expect(resultJson(await callTool(agentClient, 'agent_probe'))).toEqual({ ok: true });
  });

  it('a hidden real tool answers Unknown tool and makes no dashboard request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, ['read:conversations']);
    const result = await callTool(client, 'answer_permission', { conversation: 'c', signature: 's', choice: 'deny' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('Unknown tool answer_permission');
    expect(api.calls).toEqual([]);
  });

  it('ALL_TOOLS marks exactly the tools PAN-6304 and PAN-6363 fence for an isolated caller', () => {
    const marked = ALL_TOOLS.filter((tool) => tool.fencedForIsolated === true).map((tool) => tool.name);
    expect(marked.sort()).toEqual([...FENCED_FOR_ISOLATED_TOOLS].sort());
  });

  it('an isolated work-role agent token sees none of the fenced tools but keeps the rest (PAN-6304)', async () => {
    const client = await connectClient(fakeApi({}), AGENT_TOKEN_SCOPES.work, true, undefined, true);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    for (const fenced of FENCED_FOR_ISOLATED_TOOLS) expect(names).not.toContain(fenced);
    for (const kept of ['list_conversations', 'read_conversation', 'send_message', 'list_skill_packs', 'add_skills', 'delegate_task']) {
      expect(names).toContain(kept);
    }
  });

  it('an isolated caller gets Unknown tool for a fenced tool, with no dashboard request (PAN-6304)', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, AGENT_TOKEN_SCOPES.work, true, undefined, true);
    for (const name of ['search_conversations', 'list_pending_input']) {
      const result = await callTool(client, name, { query: 'x' });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toBe(`Unknown tool ${name}`);
    }
    expect(api.calls).toEqual([]);
  });

  it('a bot with read:state and tell sees list, claim and report but not send_bot_task (PAN-6363 D-11)', async () => {
    const client = await connectClient(fakeApi({}), ['read:state', 'tell'], false, undefined, false, true);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of ['list_bot_tasks', 'claim_bot_task', 'report_bot_task']) expect(names).toContain(name);
    expect(names).not.toContain('send_bot_task');
  });

  it('a read-only bot sees list_bot_tasks only, and no one but a bot sees the bot tools (PAN-6363 D-10)', async () => {
    const readOnlyBot = await connectClient(fakeApi({}), ['read:state', 'read:conversations'], false, undefined, false, true);
    const botNames = (await readOnlyBot.listTools()).tools.map((tool) => tool.name).filter((name) => name.includes('bot_task'));
    expect(botNames).toEqual(['list_bot_tasks']);

    const agent = await connectClient(fakeApi({}), AGENT_TOKEN_SCOPES.work, true);
    const agentNames = (await agent.listTools()).tools.map((tool) => tool.name);
    expect(agentNames).toContain('send_bot_task');
    for (const name of ['list_bot_tasks', 'claim_bot_task', 'report_bot_task']) expect(agentNames).not.toContain(name);

    const isolated = await connectClient(fakeApi({}), AGENT_TOKEN_SCOPES.work, true, undefined, true);
    expect((await isolated.listTools()).tools.map((tool) => tool.name)).not.toContain('send_bot_task');
  });

  it('a non-isolated work-role agent token still sees search_conversations and list_pending_input (PAN-6304)', async () => {
    const client = await connectClient(fakeApi({}), AGENT_TOKEN_SCOPES.work, true);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('search_conversations');
    expect(names).toContain('list_pending_input');
  });

  it('the session of a managed bot sees its own tools and no other, and nobody else sees them (PAN-8189)', async () => {
    const own = ['list_bot_abilities', 'read_bot_skill', 'use_connected_tool', 'ask_for_account', 'send_bot_file', 'suggest_bot_note', 'list_bot_items', 'add_bot_item', 'update_bot_item', 'start_bot_issue', 'start_bot_workers', 'read_bot_work', 'ask_bot', 'read_bot_questions', 'read_specialist_report', 'list_my_rules', 'propose_rule', 'pause_my_rule'];
    const refusal = { status: 'refused', effect: { status: 'refused', code: 'tool-not-allowed' }, reason: 'The person who runs you can allow it on the Bots page.' };
    const api = fakeApi({ 'POST /api/managed-bots/effects': { status: 403, json: refusal } });
    const session = await connectClient(api, AGENT_TOKEN_SCOPES.work, true, undefined, true, false, true);
    expect((await session.listTools()).tools.map((tool) => tool.name)).toEqual(own);
    expect(resultText(await callTool(session, 'delegate_task', { task: 'x' }))).toBe('Unknown tool delegate_task');
    expect(api.calls).toEqual([]);

    const refused = await callTool(session, 'use_connected_tool', { tool: 'mbt_1', operationId: 'operation-1' });
    expect(refused.isError).toBe(true);
    expect(resultText(refused)).toContain('on the Bots page');
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/managed-bots/effects', body: { action: 'tool.call', resource: 'mbt_1', args: {}, operationId: 'operation-1' } }]);

    for (const other of [await connectClient(api, AGENT_TOKEN_SCOPES.work, true), await connectClient(api, ['read:state', 'tell'], false, undefined, false, true)]) {
      const names = (await other.listTools()).tools.map((tool) => tool.name);
      for (const name of own) expect(names).not.toContain(name);
    }
  });
});
