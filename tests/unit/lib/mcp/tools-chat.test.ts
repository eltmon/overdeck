/** PAN-8250 WI-2: attach_chat_files hands the message id and the paths to the self route. */
import { describe, expect, it } from 'vitest';

import { CHAT_TOOLS } from '../../../../src/lib/mcp/tools-chat.js';
import { callTool, connectClient, fakeApi, resultJson, resultText } from './harness.js';

const ROUTE = 'POST /api/self/chat-answer-files';

describe('MCP tool: attach_chat_files (PAN-8250)', () => {
  it('posts the message and the paths, and passes the answer on', async () => {
    const json = { kept: [{ name: 'fix.patch', size: 12 }], refused: [], folders: ['/p'], note: 'Do not write that they arrived.' };
    const api = fakeApi({ [ROUTE]: { status: 200, json } });
    const client = await connectClient(api, ['tell'], true, CHAT_TOOLS);
    expect(resultJson(await callTool(client, 'attach_chat_files', { message: 'id-1', files: ['fix.patch'] }))).toEqual(json);
    expect(resultJson(await callTool(client, 'attach_chat_files', { message: 'id-1', files: [] }))).toEqual(json);
    expect(api.calls.map(({ body }) => body)).toEqual([{ message: 'id-1', files: ['fix.patch'] }, { message: 'id-1', files: [] }]);
  });

  it('shows the sentence of a refusal', async () => {
    const api = fakeApi({ [ROUTE]: { status: 409, json: { error: 'The answer to this message was already made.', code: 'answer-made' } } });
    const result = await callTool(await connectClient(api, ['tell'], true, CHAT_TOOLS), 'attach_chat_files', { message: 'id-1', files: ['a.md'] });
    expect([result.isError, resultText(result)]).toEqual([true, 'HTTP 409: The answer to this message was already made.']);
  });

  it('asks for a message and a list of paths before it sends anything', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, ['tell'], true, CHAT_TOOLS);
    for (const args of [{ files: [] }, { message: 'id-1' }, { message: 'id-1', files: 'a.md' }, { message: 'id-1', files: [1] }]) expect((await callTool(client, 'attach_chat_files', args)).isError).toBe(true);
    expect(api.calls).toEqual([]);
  });
});
