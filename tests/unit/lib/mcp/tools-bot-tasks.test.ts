/** PAN-6363 WI-6: the bot task tools proxy the /api/bot-tasks routes. */
import { describe, expect, it } from 'vitest';

import { callTool, connectClient, fakeApi, resultJson, resultText } from './harness.js';

const AGENT_SCOPES = ['read:state', 'tell'];
const TASK = 'bt_0123456789abcdef';

describe('bot task tools (PAN-6363)', () => {
  it('send_bot_task posts bot, text, files and expiresInHours (ac4)', async () => {
    const api = fakeApi({ 'POST /api/bot-tasks': { status: 201, json: { task: { id: TASK } } } });
    const client = await connectClient(api, AGENT_SCOPES, true);

    const result = await callTool(client, 'send_bot_task', { bot: 'Grok Bot', text: 'Post it.', files: ['out/video.mp4'], expiresInHours: 24 });

    expect(resultJson(result)).toEqual({ task: { id: TASK } });
    expect(api.calls).toEqual([{
      method: 'POST',
      path: '/api/bot-tasks',
      body: { bot: 'Grok Bot', text: 'Post it.', files: ['out/video.mp4'], expiresInHours: 24 },
    }]);
  });

  it('send_bot_task omits absent optional fields and surfaces the candidate bots on a refusal', async () => {
    const candidates = [{ clientId: 'odc_a', name: 'Cursor', product: 'Grok Bot', level: 'message', lastUsedAt: null }];
    const api = fakeApi({ 'POST /api/bot-tasks': { status: 409, json: { error: 'more than one connected bot matches', code: 'ambiguous-bot', candidates } } });
    const client = await connectClient(api, AGENT_SCOPES, true);

    const result = await callTool(client, 'send_bot_task', { bot: 'Grok Bot', text: 'Post it.' });

    expect(api.calls[0]?.body).toEqual({ bot: 'Grok Bot', text: 'Post it.' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('HTTP 409: more than one connected bot matches');
    expect(resultText(result)).toContain('"code": "ambiguous-bot"');
    expect(resultText(result)).toContain('odc_a');
  });

  it('send_bot_task rejects bad arguments without a request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, AGENT_SCOPES, true);
    expect((await callTool(client, 'send_bot_task', { text: 'x' })).isError).toBe(true);
    expect((await callTool(client, 'send_bot_task', { bot: 'b', text: 'x', files: Array(5).fill('f') })).isError).toBe(true);
    expect((await callTool(client, 'send_bot_task', { bot: 'b', text: 'x', expiresInHours: 200 })).isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it('list_bot_tasks reads the inbox and claim_bot_task posts the claim', async () => {
    const api = fakeApi({
      'GET /api/bot-tasks/inbox': { status: 200, json: { tasks: [] } },
      [`POST /api/bot-tasks/${TASK}/claim`]: { status: 200, json: { task: { id: TASK, reclaimed: false } } },
    });
    const client = await connectClient(api, AGENT_SCOPES, false, undefined, false, true);

    expect(resultJson(await callTool(client, 'list_bot_tasks'))).toEqual({ tasks: [] });
    expect(resultJson(await callTool(client, 'claim_bot_task', { taskId: TASK }))).toEqual({ task: { id: TASK, reclaimed: false } });
    expect(api.calls).toEqual([
      { method: 'GET', path: '/api/bot-tasks/inbox' },
      { method: 'POST', path: `/api/bot-tasks/${TASK}/claim`, body: {} },
    ]);
  });

  it('report_bot_task posts the status body, and a missing taskId is a tool error without a request (ac4)', async () => {
    const api = fakeApi({
      [`POST /api/bot-tasks/${TASK}/report`]: { status: 200, json: { task: { id: TASK, status: 'done' } } },
    });
    const client = await connectClient(api, AGENT_SCOPES, false, undefined, false, true);

    const missing = await callTool(client, 'report_bot_task', { status: 'done' });
    expect(missing.isError).toBe(true);
    expect(api.calls).toEqual([]);

    await callTool(client, 'report_bot_task', { taskId: TASK, status: 'done', text: 'Posted.', links: ['https://youtu.be/x'], reason: 'ignored' });
    await callTool(client, 'report_bot_task', { taskId: TASK, status: 'failed', reason: 'X refused.', text: 'ignored' });
    expect(api.calls).toEqual([
      { method: 'POST', path: `/api/bot-tasks/${TASK}/report`, body: { status: 'done', text: 'Posted.', links: ['https://youtu.be/x'] } },
      { method: 'POST', path: `/api/bot-tasks/${TASK}/report`, body: { status: 'failed', reason: 'X refused.' } },
    ]);

    expect((await callTool(client, 'report_bot_task', { taskId: TASK, status: 'maybe' })).isError).toBe(true);
    expect(api.calls).toHaveLength(2);
  });

  it('a task-ended refusal names the code and the status', async () => {
    const api = fakeApi({
      [`POST /api/bot-tasks/${TASK}/claim`]: { status: 409, json: { error: 'this task already ended: done', code: 'task-ended', status: 'done' } },
    });
    const client = await connectClient(api, AGENT_SCOPES, false, undefined, false, true);
    const result = await callTool(client, 'claim_bot_task', { taskId: TASK });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('"code": "task-ended"');
    expect(resultText(result)).toContain('"status": "done"');
  });

  it('the item tools of a managed bot pick the route by the action, and pass on what is not over (PAN-8190)', async () => {
    const dependencies = [{ kind: 'worker', ref: 'mbj_1', state: 'running' }];
    const api = fakeApi({
      'POST /api/managed-bots/me/items': { status: 201, json: { item: { id: 'mbi_1' } } },
      'POST /api/managed-bots/items/mbi_1/change': { status: 200, json: { item: { id: 'mbi_1' } } },
      'POST /api/managed-bots/items/mbi_1/state': { status: 409, json: { error: 'not over', code: 'live-dependency', dependencies } },
      'GET /api/managed-bots/items/mbi_1': { status: 200, json: { history: [] } },
    });
    const session = await connectClient(api, AGENT_SCOPES, true, undefined, true, false, true);
    await callTool(session, 'add_bot_item', { title: 'Send it', operationId: 'operation-1' });
    await callTool(session, 'update_bot_item', { item: 'mbi_1', action: 'comment', text: 'Half done', operationId: 'operation-2' });
    await callTool(session, 'update_bot_item', { item: 'mbi_1', action: 'assign', version: 1, operationId: 'operation-3' });
    const refused = await callTool(session, 'update_bot_item', { item: 'mbi_1', action: 'done', version: 1, operationId: 'operation-4' });
    expect(refused.isError).toBe(true);
    expect(resultText(refused)).toContain('"ref": "mbj_1"');
    expect(resultJson(await callTool(session, 'list_bot_items', { item: 'mbi_1' }))).toEqual({ history: [] });
    expect(api.calls.map(({ path, body }) => [path, body])).toEqual([
      ['/api/managed-bots/me/items', { title: 'Send it', operationId: 'operation-1' }],
      ['/api/managed-bots/items/mbi_1/change', { action: 'comment', text: 'Half done', operationId: 'operation-2' }],
      ['/api/managed-bots/items/mbi_1/state', { action: 'assign', to: { kind: 'operator' }, version: 1, operationId: 'operation-3' }],
      ['/api/managed-bots/items/mbi_1/state', { action: 'done', version: 1, operationId: 'operation-4' }],
      ['/api/managed-bots/items/mbi_1', undefined],
    ]);
  });

  it('the work tools of a managed bot ask the broker, and start nothing themselves (PAN-8191)', async () => {
    const api = fakeApi({
      'POST /api/managed-bots/effects': { status: 202, json: { effect: { status: 'waiting' } } },
      'GET /api/managed-bots/work': { status: 200, json: { work: [] } },
    });
    const session = await connectClient(api, AGENT_SCOPES, true, undefined, true, false, true);
    const tasks = [{ name: 'fix', brief: 'Fix it.', repo: 'api' }];
    await callTool(session, 'start_bot_issue', { issue: 'pan-12', operationId: 'operation-1' });
    await callTool(session, 'start_bot_workers', { issue: 'PAN-12', tasks, operationId: 'operation-2' });
    await callTool(session, 'send_bot_file', { path: 'report.md', operationId: 'operation-3' });
    expect(resultJson(await callTool(session, 'read_bot_work', {}))).toEqual({ work: [] });
    expect(api.calls.map(({ path, body }) => [path, body])).toEqual([
      ['/api/managed-bots/effects', { action: 'issue.start', resource: 'PAN-12', args: {}, operationId: 'operation-1' }],
      ['/api/managed-bots/effects', { action: 'workers.start', resource: 'PAN-12', args: { tasks }, operationId: 'operation-2' }],
      ['/api/managed-bots/effects', { action: 'thread.file', resource: 'thread', args: { path: 'report.md' }, operationId: 'operation-3' }],
      ['/api/managed-bots/work', undefined],
    ]);
  });
});
