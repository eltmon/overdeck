/**
 * PAN-4649 W-6: the MCP write tools send the exact route, method and body,
 * and an unknown `machine` stops a start tool before any POST.
 */
import { describe, expect, it } from 'vitest';

import { requiredScopeFor } from '../../../../src/dashboard/server/route-scopes.js';
import { WRITE_TOOLS } from '../../../../src/lib/mcp/tools-write.js';
import { callTool, connectClient, fakeApi, resultJson, resultText } from './harness.js';

const SCOPES = ['read:state', 'read:conversations', 'operate'];

describe('MCP write tools (PAN-4649 W-6)', () => {
  it('the write tools are send_message, start_conversation, start_worker, start_issue, stop_conversation, resume_conversation, interrupt_conversation, archive_conversation, unarchive_conversation and add_skills', () => {
    expect(WRITE_TOOLS.map((tool) => tool.name)).toEqual([
      'send_message', 'start_conversation', 'start_worker', 'start_issue', 'stop_conversation', 'resume_conversation', 'interrupt_conversation',
      'archive_conversation', 'unarchive_conversation', 'add_skills',
    ]);
  });

  it('PAN-5465: add_skills without conversation posts to the self route', async () => {
    const api = fakeApi({ 'POST /api/self/skills': { status: 200, json: { outcome: 'queued', added: ['mattpocock/tdd'], warnings: [] } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'add_skills', { packs: ['mattpocock'] });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toMatchObject({ outcome: 'queued' });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/self/skills', body: { packs: ['mattpocock'] } }]);
  });

  it('PAN-5465: add_skills with conversation posts packs, skills and restart to the encoded conversation route', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv-a/skills': { status: 200, json: { outcome: 'restarted', added: ['p/s'], warnings: [] } } });
    const client = await connectClient(api, SCOPES);
    expect((await callTool(client, 'add_skills', { conversation: 'conv-a', packs: ['mattpocock'], skills: ['p/s'], restart: true })).isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/conv-a/skills', body: { packs: ['mattpocock'], skills: ['p/s'], restart: true } }]);
  });

  it('PAN-5465: add_skills rejects a non-list packs value before any request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'add_skills', { packs: 'mattpocock' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('packs must be a list of ids');
    expect(api.calls).toEqual([]);
  });

  it('PAN-5465: add_skills needs operate, the scope of both skill routes', () => {
    const addSkills = WRITE_TOOLS.find((candidate) => candidate.name === 'add_skills')!;
    expect(addSkills.scope).toBe('operate');
    expect(addSkills.scope).toBe(requiredScopeFor('POST', '/api/self/skills'));
    expect(addSkills.scope).toBe(requiredScopeFor('POST', '/api/conversations/c/skills'));
    expect(addSkills.audience).toBe('any');
  });

  it('PAN-5091: resume_conversation posts {} to the encoded conversation resume route', async () => {
    const api = fakeApi({ 'POST /api/conversations/%40desk%2Fconv-a/resume': { status: 200, json: { name: 'conv-a', status: 'active', reattached: false } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'resume_conversation', { conversation: '@desk/conv-a' });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toMatchObject({ name: 'conv-a', reattached: false });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/%40desk%2Fconv-a/resume', body: {} }]);
  });

  it('PAN-6884: resume_conversation with sendResumeMessage false leaves out the resume message, and refuses a non-boolean', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv-a/resume': { status: 200, json: { name: 'conv-a', reattached: false } } });
    const client = await connectClient(api, SCOPES);
    expect((await callTool(client, 'resume_conversation', { conversation: 'conv-a', sendResumeMessage: false })).isError).toBeFalsy();
    expect((await callTool(client, 'resume_conversation', { conversation: 'conv-a', sendResumeMessage: 'no' })).isError).toBe(true);
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/conv-a/resume', body: { sendResumeContract: false } }]);
  });

  it('PAN-5091: resume_conversation returns the route refusal as an error', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv-a/resume': { status: 404, json: { error: 'Conversation not found' } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'resume_conversation', { conversation: 'conv-a' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('HTTP 404: Conversation not found');
  });

  it('PAN-5091: resume_conversation needs the resume route\'s scope (operate), is listed to any token, and is hidden without it', async () => {
    const resume = WRITE_TOOLS.find((candidate) => candidate.name === 'resume_conversation')!;
    expect(resume.scope).toBe(requiredScopeFor('POST', '/api/conversations/c/resume'));
    expect(resume.scope).toBe('operate');
    expect(resume.audience).toBe('any');
    const readOnly = await connectClient(fakeApi({}), ['read:state', 'read:conversations']);
    expect((await readOnly.listTools()).tools.map((tool) => tool.name)).not.toContain('resume_conversation');
    const operator = await connectClient(fakeApi({}), SCOPES);
    expect((await operator.listTools()).tools.map((tool) => tool.name)).toContain('resume_conversation');
  });

  it('PAN-5853: archive_conversation posts {} to the encoded conversation archive route', async () => {
    const api = fakeApi({ 'POST /api/conversations/%40desk%2Fconv-a/archive': { status: 200, json: { success: true } } });
    const client = await connectClient(api, SCOPES);
    expect((await callTool(client, 'archive_conversation', { conversation: '@desk/conv-a' })).isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/%40desk%2Fconv-a/archive', body: {} }]);
  });

  it('PAN-5853: unarchive_conversation posts {} to the conversation unarchive route', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv-a/unarchive': { status: 200, json: { success: true } } });
    const client = await connectClient(api, SCOPES);
    expect((await callTool(client, 'unarchive_conversation', { conversation: 'conv-a' })).isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/conv-a/unarchive', body: {} }]);
  });

  it('PAN-5853: archive_conversation and unarchive_conversation need their routes\' scope (operate) and are listed to any token', () => {
    for (const [name, action] of [['archive_conversation', 'archive'], ['unarchive_conversation', 'unarchive']] as const) {
      const tool = WRITE_TOOLS.find((candidate) => candidate.name === name)!;
      expect(tool.scope, name).toBe(requiredScopeFor('POST', `/api/conversations/c/${action}`));
      expect(tool.scope, name).toBe('operate');
      expect(tool.audience, name).toBe('any');
    }
  });

  it('PAN-4938: stop_conversation posts {} to the encoded conversation stop route', async () => {
    const api = fakeApi({ 'POST /api/conversations/%40desk%2Fconv-a/stop': { status: 200, json: { ok: true } } });
    const client = await connectClient(api, SCOPES);
    expect((await callTool(client, 'stop_conversation', { conversation: '@desk/conv-a' })).isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/%40desk%2Fconv-a/stop', body: {} }]);
  });

  it('PAN-4938: interrupt_conversation posts {} to the abort route and returns its Pi-only error unchanged', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv-a/abort': { status: 400, json: { error: 'Abort control endpoint is only supported for Pi conversations' } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'interrupt_conversation', { conversation: 'conv-a' });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/conv-a/abort', body: {} }]);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('HTTP 400: Abort control endpoint is only supported for Pi conversations');
  });

  it('PAN-4938: stop_conversation and interrupt_conversation need their routes\' scopes and are listed to any token', () => {
    const stop = WRITE_TOOLS.find((candidate) => candidate.name === 'stop_conversation')!;
    const interrupt = WRITE_TOOLS.find((candidate) => candidate.name === 'interrupt_conversation')!;
    expect(stop.scope).toBe(requiredScopeFor('POST', '/api/conversations/c/stop'));
    expect(interrupt.scope).toBe(requiredScopeFor('POST', '/api/conversations/c/abort'));
    expect(stop.audience).toBe('any');
    expect(interrupt.audience).toBe('any');
  });

  it('PAN-4938: start_issue posts the given fields to the fleet issue-start route', async () => {
    const api = fakeApi({ 'POST /api/fleet/issues/PAN-1/start': { status: 200, json: { issueId: 'PAN-1', agentId: 'agent-pan-1', machine: { self: true }, reason: null } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'start_issue', { issueId: 'PAN-1', model: 'opus', machine: 'auto', needs: ['docker'] });
    expect(resultJson(result)).toMatchObject({ issueId: 'PAN-1', agentId: 'agent-pan-1' });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/fleet/issues/PAN-1/start', body: { model: 'opus', machine: 'auto', needs: ['docker'] } }]);
  });

  it('PAN-4938: a 422 start_issue answer tells the caller to plan first', async () => {
    const api = fakeApi({ 'POST /api/fleet/issues/PAN-1/start': { status: 422, json: { error: 'PAN-1 has no readable plan' } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'start_issue', { issueId: 'PAN-1' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('HTTP 422: PAN-1 has no readable plan. If PAN-1 is not planned yet, run pan start PAN-1, which plans first.');
    expect(resultText(result).endsWith('which plans first.')).toBe(true);
  });

  it('PAN-4938: start_issue needs the issue-start route\'s scope and is listed to any token', () => {
    const tool = WRITE_TOOLS.find((candidate) => candidate.name === 'start_issue')!;
    expect(tool.scope).toBe(requiredScopeFor('POST', '/api/fleet/issues/PAN-1/start'));
    expect(tool.audience).toBe('any');
  });

  it('send_message posts { message } to the encoded conversation message route', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv%2Fa/message': { status: 200, json: { ok: true } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'send_message', { conversation: 'conv/a', message: 'hello' });
    expect(result.isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/conv%2Fa/message', body: { message: 'hello' } }]);
  });

  it('PAN-4651 ac29: send_message with @desk/conv-a posts to the linked conversation through the proxy', async () => {
    const api = fakeApi({ 'POST /api/conversations/%40desk%2Fconv-a/message': { status: 200, json: { ok: true } } });
    const client = await connectClient(api, SCOPES);
    expect((await callTool(client, 'send_message', { conversation: '@desk/conv-a', message: 'hi' })).isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/%40desk%2Fconv-a/message', body: { message: 'hi' } }]);
  });

  it('send-message-tool-forms.ac1: send_message with conversation 76 sends exactly one POST to /api/conversations/76/message', async () => {
    const api = fakeApi({ 'POST /api/conversations/76/message': { status: 200, json: { ok: true } } });
    const client = await connectClient(api, SCOPES);
    expect((await callTool(client, 'send_message', { conversation: '76', message: 'hi' })).isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/76/message', body: { message: 'hi' } }]);
  });

  it('send-message-tool-forms.ac2: a Conversation not found 404 is turned into a hint naming every accepted form', async () => {
    const api = fakeApi({ 'POST /api/conversations/999999/message': { status: 404, json: { error: 'Conversation not found' } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'send_message', { conversation: '999999', message: 'hi' });
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text).toContain('numeric id');
    expect(text).toContain('/conv/<id>');
    expect(text).toContain('@<machine>/<name>');
  });

  it('send-message-tool-forms.ac3: an Unknown command 404 passes through unchanged with no added hint', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv-a/message': { status: 404, json: { error: 'Unknown command' } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'send_message', { conversation: 'conv-a', message: '/pan nope' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('HTTP 404: Unknown command');
  });

  it('send-message-tool-forms.ac4: the conversation property of send_message, stop_conversation and interrupt_conversation names the /conv/<id> form', () => {
    for (const name of ['send_message', 'stop_conversation', 'interrupt_conversation']) {
      const tool = WRITE_TOOLS.find((candidate) => candidate.name === name)!;
      const schema = tool.inputSchema as { properties: Record<string, { description?: string }> };
      expect(schema.properties['conversation']?.description).toContain('/conv/<id>');
    }
  });

  it('start_conversation posts only the given fields to the fleet route and never sends cwd', async () => {
    const api = fakeApi({ 'POST /api/fleet/conversations': { status: 201, json: { conversation: 'conv-new', machine: { label: 'desk' }, reason: null } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'start_conversation', { message: 'start', projectKey: 'overdeck', effort: 'high', cwd: '/etc' });
    expect(resultJson(result)).toEqual({ conversation: 'conv-new', machine: { label: 'desk' }, reason: null });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/fleet/conversations', body: { message: 'start', projectKey: 'overdeck', effort: 'high' } }]);
  });

  it('start_conversation passes machine and needs to the fleet route, which resolves them', async () => {
    const api = fakeApi({ 'POST /api/fleet/conversations': { status: 201, json: { conversation: '@env-laptop/conv-x' } } });
    const client = await connectClient(api, SCOPES);
    await callTool(client, 'start_conversation', { message: 'start', machine: 'auto', needs: ['docker'] });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/fleet/conversations', body: { message: 'start', machine: 'auto', needs: ['docker'] } }]);
    const refused = await callTool(client, 'start_conversation', { message: 'start', needs: 'docker' });
    expect(refused.isError).toBe(true);
  });

  it('a fleet refusal (unknown machine) is a tool error', async () => {
    const api = fakeApi({ 'POST /api/fleet/conversations': { status: 404, json: { code: 'unknown-machine', error: 'No linked machine is called laptop' } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'start_conversation', { message: 'start', machine: 'laptop' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('No linked machine is called laptop');
  });

  it('PAN-4651 ac29: start_worker with machine auto posts the worker body to POST /api/fleet/workers', async () => {
    const api = fakeApi({ 'POST /api/fleet/workers': { status: 200, json: { id: 'agent-pan-1-worker-1', machine: { label: 'desk' }, reason: 'Auto → desk', remote: false } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'start_worker', { issueId: 'PAN-1', prompt: 'look', model: 'opus', readOnly: true, name: 'scout', machine: 'auto' });
    expect(resultJson(result)).toMatchObject({ id: 'agent-pan-1-worker-1', remote: false });
    expect(api.calls).toEqual([
      { method: 'POST', path: '/api/fleet/workers', body: { issueId: 'PAN-1', prompt: 'look', model: 'opus', readOnly: true, name: 'scout', machine: 'auto' } },
    ]);
  });

  it('start_worker requires issueId and prompt before any request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES);
    expect((await callTool(client, 'start_worker', { prompt: 'look' })).isError).toBe(true);
    expect((await callTool(client, 'start_worker', { issueId: 'PAN-1', prompt: ' ' })).isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it('a 403 from the start route is a tool error naming the missing scope', async () => {
    const api = fakeApi({ 'POST /api/fleet/conversations': { status: 403, json: { error: 'insufficient_scope', missingScope: 'operate' } } });
    const client = await connectClient(api, ['read:conversations', 'operate']);
    const result = await callTool(client, 'start_conversation', { message: 'start' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('missingScope: operate');
  });
});
