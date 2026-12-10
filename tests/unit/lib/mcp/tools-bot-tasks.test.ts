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
});
