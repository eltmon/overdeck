/**
 * PAN-4927 W-SCHED1: the MCP schedule tools — one-shot scheduled messages
 * (PAN-4641) and recurring schedules (PAN-4640).
 */
import { describe, expect, it } from 'vitest';

import { ALL_TOOLS } from '../../../../src/lib/mcp/server.js';
import { SCHEDULE_TOOLS } from '../../../../src/lib/mcp/tools-schedule.js';
import { BOT_RULE_TOOLS, OWN_RULE_TOOLS } from '../../../../src/lib/mcp/tools-bot-rules.js';
import { callTool, connectClient, fakeApi, resultJson, resultText } from './harness.js';

const SCOPES = ['read:conversations', 'tell'];

describe('MCP schedule tools: schedule_message (PAN-4927 WI-2)', () => {
  it('schedule_message posts { message } to the encoded scheduled-messages route', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv-a/scheduled-messages': { status: 201, json: { id: 1, message: 'later' } } });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'schedule_message', { conversation: 'conv-a', message: 'later' });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toEqual({ id: 1, message: 'later' });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/conv-a/scheduled-messages', body: { message: 'later' } }]);
  });

  it('schedule_message with @desk/conv-a posts to %40desk%2Fconv-a', async () => {
    const api = fakeApi({ 'POST /api/conversations/%40desk%2Fconv-a/scheduled-messages': { status: 201, json: { id: 2 } } });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'schedule_message', { conversation: '@desk/conv-a', message: 'hi' });
    expect(result.isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/%40desk%2Fconv-a/scheduled-messages', body: { message: 'hi' } }]);
  });

  it('a 422 limit-detection-unsupported answer is a tool error with the route text', async () => {
    const api = fakeApi({
      'POST /api/conversations/conv-a/scheduled-messages': { status: 422, json: { error: 'limit detection is not supported for this harness' } },
    });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'schedule_message', { conversation: 'conv-a', message: 'later' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('limit detection is not supported for this harness');
  });

  it('a missing message is a tool error and sends no request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'schedule_message', { conversation: 'conv-a' });
    expect(result.isError).toBe(true);
    expect(api.calls).toEqual([]);
  });
});

describe('MCP schedule tools: schedule_recurring (PAN-4927 WI-3)', () => {
  it('schedule_recurring posts only the given fields', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv-a/schedules': { status: 201, json: { id: 1 } } });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'schedule_recurring', { conversation: 'conv-a', prompt: 'check in', cron: '0 9 * * 1-5' });
    expect(result.isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/conv-a/schedules', body: { prompt: 'check in', cron: '0 9 * * 1-5' } }]);
  });

  it('schedule_recurring passes timeZone and enabled when given', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv-a/schedules': { status: 201, json: { id: 2 } } });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    await callTool(client, 'schedule_recurring', {
      conversation: 'conv-a',
      prompt: 'check in',
      cron: '0 21 * * *',
      timeZone: 'America/New_York',
      enabled: false,
    });
    expect(api.calls).toEqual([
      {
        method: 'POST',
        path: '/api/conversations/conv-a/schedules',
        body: { prompt: 'check in', cron: '0 21 * * *', timeZone: 'America/New_York', enabled: false },
      },
    ]);
  });

  it('a 409 agent-conversation answer is a tool error', async () => {
    const api = fakeApi({
      'POST /api/conversations/conv-a/schedules': { status: 409, json: { error: 'agent conversations cannot be scheduled' } },
    });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'schedule_recurring', { conversation: 'conv-a', prompt: 'check in', cron: '0 9 * * *' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('agent conversations cannot be scheduled');
  });

  it('enabled: "yes" is a tool error and sends no request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'schedule_recurring', { conversation: 'conv-a', prompt: 'check in', cron: '0 9 * * *', enabled: 'yes' });
    expect(result.isError).toBe(true);
    expect(api.calls).toEqual([]);
  });
});

describe('MCP schedule tools: list_scheduled (PAN-4927 WI-4)', () => {
  it('list_scheduled merges both GETs into { once, recurring, onceSupported, usageLimit }', async () => {
    const api = fakeApi({
      'GET /api/conversations/conv-a/scheduled-messages': { status: 200, json: { messages: [{ id: 1, message: 'later' }], supported: true, limit: null } },
      'GET /api/conversations/conv-a/schedules': { status: 200, json: { schedules: [{ id: 2, prompt: 'check in' }] } },
    });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'list_scheduled', { conversation: 'conv-a' });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toEqual({
      once: [{ id: 1, message: 'later' }],
      recurring: [{ id: 2, prompt: 'check in' }],
      onceSupported: true,
      usageLimit: null,
    });
    expect(api.calls).toEqual([
      { method: 'GET', path: '/api/conversations/conv-a/scheduled-messages' },
      { method: 'GET', path: '/api/conversations/conv-a/schedules' },
    ]);
  });

  it('a 404 on the scheduled-messages GET is the tool error', async () => {
    const api = fakeApi({
      'GET /api/conversations/conv-a/scheduled-messages': { status: 404, json: { error: 'conversation not found' } },
      'GET /api/conversations/conv-a/schedules': { status: 200, json: { schedules: [] } },
    });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'list_scheduled', { conversation: 'conv-a' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('conversation not found');
  });

  it('a 403 on the schedules GET is the tool error, never a partial result', async () => {
    const api = fakeApi({
      'GET /api/conversations/conv-a/scheduled-messages': { status: 200, json: { messages: [], supported: true, limit: null } },
      'GET /api/conversations/conv-a/schedules': { status: 403, json: { error: 'insufficient_scope', missingScope: 'read:conversations' } },
    });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'list_scheduled', { conversation: 'conv-a' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('missingScope: read:conversations');
  });
});

describe('MCP schedule tools: update_scheduled (PAN-4927 WI-5)', () => {
  it('kind once patches { message } on scheduled-messages/:id', async () => {
    const api = fakeApi({ 'PATCH /api/conversations/conv-a/scheduled-messages/1': { status: 200, json: { id: 1, message: 'new text' } } });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'update_scheduled', { conversation: 'conv-a', kind: 'once', id: 1, message: 'new text' });
    expect(result.isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'PATCH', path: '/api/conversations/conv-a/scheduled-messages/1', body: { message: 'new text' } }]);
  });

  it('kind recurring patches only the present fields on schedules/:id', async () => {
    const api = fakeApi({ 'PATCH /api/conversations/conv-a/schedules/2': { status: 200, json: { id: 2 } } });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'update_scheduled', { conversation: 'conv-a', kind: 'recurring', id: 2, enabled: false });
    expect(result.isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'PATCH', path: '/api/conversations/conv-a/schedules/2', body: { enabled: false } }]);
  });

  it('kind once with cron is a tool error and sends no request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'update_scheduled', { conversation: 'conv-a', kind: 'once', id: 1, message: 'x', cron: '0 9 * * *' });
    expect(result.isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it('kind recurring with message is a tool error', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'update_scheduled', { conversation: 'conv-a', kind: 'recurring', id: 2, message: 'x' });
    expect(result.isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it('id 0 and kind "later" are tool errors', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    expect((await callTool(client, 'update_scheduled', { conversation: 'conv-a', kind: 'once', id: 0, message: 'x' })).isError).toBe(true);
    expect((await callTool(client, 'update_scheduled', { conversation: 'conv-a', kind: 'later', id: 1, message: 'x' })).isError).toBe(true);
    expect(api.calls).toEqual([]);
  });
});

describe('MCP schedule tools: delete_scheduled (PAN-4927 WI-6)', () => {
  it('kind once deletes scheduled-messages/:id with no body', async () => {
    const api = fakeApi({ 'DELETE /api/conversations/conv-a/scheduled-messages/1': { status: 200, json: { ok: true } } });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'delete_scheduled', { conversation: 'conv-a', kind: 'once', id: 1 });
    expect(result.isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'DELETE', path: '/api/conversations/conv-a/scheduled-messages/1' }]);
  });

  it('kind recurring deletes schedules/:id', async () => {
    const api = fakeApi({ 'DELETE /api/conversations/conv-a/schedules/2': { status: 200, json: { ok: true } } });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'delete_scheduled', { conversation: 'conv-a', kind: 'recurring', id: 2 });
    expect(result.isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'DELETE', path: '/api/conversations/conv-a/schedules/2' }]);
  });

  it('a 409 already-sent is a tool error with the route text', async () => {
    const api = fakeApi({ 'DELETE /api/conversations/conv-a/scheduled-messages/1': { status: 409, json: { error: 'message already sent' } } });
    const client = await connectClient(api, SCOPES, false, SCHEDULE_TOOLS);
    const result = await callTool(client, 'delete_scheduled', { conversation: 'conv-a', kind: 'once', id: 1 });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('message already sent');
  });
});

describe('MCP schedule tools registered in ALL_TOOLS (PAN-4927 WI-7, epic AC-10)', () => {
  it('a read:conversations + tell token lists all five schedule tools', async () => {
    const api = fakeApi({
      'POST /api/conversations/conv-a/scheduled-messages': { status: 201, json: { id: 1 } },
      'POST /api/conversations/conv-a/schedules': { status: 201, json: { id: 2 } },
      'GET /api/conversations/conv-a/scheduled-messages': { status: 200, json: { messages: [{ id: 1 }], supported: true, limit: null } },
      'GET /api/conversations/conv-a/schedules': { status: 200, json: { schedules: [{ id: 2 }] } },
      'DELETE /api/conversations/conv-a/scheduled-messages/1': { status: 200, json: { ok: true } },
      'DELETE /api/conversations/conv-a/schedules/2': { status: 200, json: { ok: true } },
    });
    const client = await connectClient(api, SCOPES);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['schedule_message', 'schedule_recurring', 'list_scheduled', 'update_scheduled', 'delete_scheduled']),
    );

    expect((await callTool(client, 'schedule_message', { conversation: 'conv-a', message: 'later' })).isError).toBeFalsy();
    expect((await callTool(client, 'schedule_recurring', { conversation: 'conv-a', prompt: 'check in', cron: '0 9 * * *' })).isError).toBeFalsy();
    expect((await callTool(client, 'list_scheduled', { conversation: 'conv-a' })).isError).toBeFalsy();
    expect((await callTool(client, 'delete_scheduled', { conversation: 'conv-a', kind: 'once', id: 1 })).isError).toBeFalsy();
    expect((await callTool(client, 'delete_scheduled', { conversation: 'conv-a', kind: 'recurring', id: 2 })).isError).toBeFalsy();

    expect(api.calls).toEqual([
      { method: 'POST', path: '/api/conversations/conv-a/scheduled-messages', body: { message: 'later' } },
      { method: 'POST', path: '/api/conversations/conv-a/schedules', body: { prompt: 'check in', cron: '0 9 * * *' } },
      { method: 'GET', path: '/api/conversations/conv-a/scheduled-messages' },
      { method: 'GET', path: '/api/conversations/conv-a/schedules' },
      { method: 'DELETE', path: '/api/conversations/conv-a/scheduled-messages/1' },
      { method: 'DELETE', path: '/api/conversations/conv-a/schedules/2' },
    ]);
  });

  it('a read:conversations-only token lists list_scheduled and none of schedule_message, schedule_recurring, update_scheduled, delete_scheduled', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, ['read:conversations']);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('list_scheduled');
    expect(names).not.toContain('schedule_message');
    expect(names).not.toContain('schedule_recurring');
    expect(names).not.toContain('update_scheduled');
    expect(names).not.toContain('delete_scheduled');

    const result = await callTool(client, 'schedule_message', { conversation: 'conv-a', message: 'later' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('Unknown tool schedule_message');
    expect(api.calls).toEqual([]);
  });

  it('ALL_TOOLS carries the five schedule tools in order between the write and approve tools', () => {
    const names = ALL_TOOLS.map((tool) => tool.name);
    expect(names.slice(names.indexOf('schedule_message'), names.indexOf('schedule_message') + 5)).toEqual([
      'schedule_message',
      'schedule_recurring',
      'list_scheduled',
      'update_scheduled',
      'delete_scheduled',
    ]);
  });
});

describe('MCP tools for the rules of managed bots (PAN-8192)', () => {
  const rule = { name: 'Report', trigger: { kind: 'daily', time: '09:00' }, task: 'Write it.' };

  it('previews, saves, edits, changes and lists rules through the typed routes, and sends only the known fields', async () => {
    const api = fakeApi({
      'POST /api/managed-bots/mb_1/rules/preview': { status: 200, json: { preview: {} } },
      'POST /api/managed-bots/mb_1/rules': { status: 201, json: { rule: { id: 'mbr_1' } } },
      'POST /api/managed-bots/rules/mbr_1/change': { status: 200, json: { rule: { id: 'mbr_1' } } },
      'GET /api/managed-bots/rules?bot=mb_1': { status: 200, json: { rules: [] } },
      'GET /api/managed-bots/rules/mbr_1': { status: 200, json: { rule: {} } },
    });
    const client = await connectClient(api, ['read:state', 'tell'], false, BOT_RULE_TOOLS);
    await callTool(client, 'save_bot_rule', { bot: 'mb_1', ...rule, preview: true });
    await callTool(client, 'save_bot_rule', { bot: 'mb_1', ...rule, operationId: 'operation-1' });
    await callTool(client, 'save_bot_rule', { bot: 'mb_1', rule: 'mbr_1', version: 1, task: 'More.', operationId: 'operation-2' });
    await callTool(client, 'change_bot_rule', { rule: 'mbr_1', action: 'pause', version: 2, operationId: 'operation-3' });
    await callTool(client, 'list_bot_rules', { bot: 'mb_1' });
    await callTool(client, 'list_bot_rules', { rule: 'mbr_1' });
    expect(api.calls).toEqual([
      { method: 'POST', path: '/api/managed-bots/mb_1/rules/preview', body: rule },
      { method: 'POST', path: '/api/managed-bots/mb_1/rules', body: { ...rule, operationId: 'operation-1' } },
      { method: 'POST', path: '/api/managed-bots/rules/mbr_1/change', body: { task: 'More.', action: 'edit', version: 1, operationId: 'operation-2' } },
      { method: 'POST', path: '/api/managed-bots/rules/mbr_1/change', body: { action: 'pause', version: 2, operationId: 'operation-3' } },
      { method: 'GET', path: '/api/managed-bots/rules?bot=mb_1' },
      { method: 'GET', path: '/api/managed-bots/rules/mbr_1' },
    ]);
  });

  it('lets the session of a bot propose for itself only, and passes on that the operator has to confirm', async () => {
    const api = fakeApi({
      'POST /api/managed-bots/me/rules': { status: 201, json: { rule: { id: 'mbr_1', state: 'draft' } } },
      'POST /api/managed-bots/rules/mbr_1/change': { status: 403, json: { error: 'The operator confirmed this rule.', code: 'confirmed-rule' } },
    });
    const session = await connectClient(api, ['read:state', 'tell'], true, OWN_RULE_TOOLS, true, false, true);
    await callTool(session, 'propose_rule', { ...rule, bot: 'mb_2', project: 'secret', operationId: 'operation-1' });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/managed-bots/me/rules', body: { ...rule, operationId: 'operation-1' } }]);
    const refused = await callTool(session, 'pause_my_rule', { rule: 'mbr_1', version: 1, operationId: 'operation-2' });
    expect(refused.isError).toBe(true);
    expect(resultText(refused)).toContain('confirmed-rule');
  });
});
