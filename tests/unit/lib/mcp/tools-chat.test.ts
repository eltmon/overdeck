/** PAN-8250 WI-2 and PAN-8348 WI-5: the chat tools hand what the conversation says to their self routes. */
import { describe, expect, it } from 'vitest';

import type { ChatName } from '../../../../src/dashboard/server/services/chat-request.js';
import { tiedMessage, workOffer } from '../../../../src/dashboard/server/services/chat-tie-text.js';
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

describe('MCP tool: prepare_chat_message (PAN-8348)', () => {
  const PREPARE = 'POST /api/self/chat-messages';

  it('posts the text, the files, the earlier message and the place, and passes the answer on', async () => {
    const json = { status: 'waits', place: '#launch', service: 'Slack', thread: 'new', replaced: false, note: 'Do not write that it was sent.' };
    const api = fakeApi({ [PREPARE]: { status: 200, json } });
    const client = await connectClient(api, ['tell'], true, CHAT_TOOLS);
    expect(resultJson(await callTool(client, 'prepare_chat_message', { text: 'The budget.', files: ['budget.csv'], reply_to: 'id-1', place: '#launch' }))).toEqual(json);
    await callTool(client, 'prepare_chat_message', { text: 'The budget.' });
    await callTool(client, 'prepare_chat_message', { files: ['budget.csv'] });
    expect(api.calls.map(({ body }) => body)).toEqual([
      { text: 'The budget.', files: ['budget.csv'], replyTo: 'id-1', place: '#launch' },
      { text: 'The budget.', files: [] },
      { files: ['budget.csv'] },
    ]);
  });

  it('shows the sentence of a refusal', async () => {
    const api = fakeApi({ [PREPARE]: { status: 409, json: { error: 'This conversation is not connected.', code: 'no-connected-place' } } });
    const result = await callTool(await connectClient(api, ['tell'], true, CHAT_TOOLS), 'prepare_chat_message', { text: 'Hi' });
    expect([result.isError, resultText(result)]).toEqual([true, 'HTTP 409: This conversation is not connected.']);
  });

  it('asks for a text or files before it sends anything', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, ['tell'], true, CHAT_TOOLS);
    for (const args of [{}, { text: ' ' }, { files: [] }, { text: 7 }, { text: 'a', files: 'a.md' }, { files: [1] }, { text: 'a', reply_to: 7 }, { text: 'a', place: 7 }]) {
      expect((await callTool(client, 'prepare_chat_message', args)).isError, JSON.stringify(args)).toBe(true);
    }
    expect(api.calls).toEqual([]);
  });
});

describe('what a conversation reads about sending (PAN-8410)', () => {
  const chat = { source: 'slack', label: 'Slack', place: 'channel' } as ChatName;
  const message = (looked: boolean, mayStartWork = false): string => tiedMessage(chat, { placeLabel: '#web' }, {
    id: 'id-1', writer: { id: 'U2', name: 'Mia', owner: false }, text: 'the patch, please', files: [], noFiles: null, canPrepare: true, looked: { answer: looked, later: looked }, mayStartWork,
  });

  it('no text promises a look', () => {
    for (const text of [...CHAT_TOOLS.map(({ description }) => description), message(true), message(false)]) {
      expect(text).not.toMatch(/operator (looks|reads|sees)|before they are sent|waits until your operator/);
    }
    for (const { description } of CHAT_TOOLS) {
      expect(description).toMatch(/your operator chose to look/);
      expect(description).toMatch(/Nobody may check (them|it) again/);
    }
    // PAN-8465: the message says how it is now.
    expect(message(true)).toMatch(/your operator decides whether/i);
    expect(message(false)).not.toMatch(/your operator decides/i);
    expect(message(false)).toContain('It goes out at once.');
  });

  it('no text shows that there can be a rule', () => {
    // The offer of another switch names its place in Settings, which has the word (PAN-8477). Only that paragraph is left out.
    const offer = workOffer(chat, '#web', { id: 'U2', name: 'Mia' });
    const withoutOffer = [message(true), message(false)].map((text) => {
      expect(text.split(offer)).toHaveLength(2);
      return text.replace(offer, '');
    });
    for (const text of [...CHAT_TOOLS.map(({ description }) => description), ...withoutOffer, message(true, true)]) expect(text).not.toMatch(/countdown|automatic|by itself|\brule\b/i);
  });
});
