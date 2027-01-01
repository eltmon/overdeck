/** PAN-8322: what the stand-in for OpenAI's API tells codex-conversation.mjs, in the form that Codex sends and reads. */
import { request as httpRequest } from 'node:http';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { answerTo, QUESTION, startStandInOpenAi } from '../../../scripts/windows/stand-in-openai.mjs';

const user = (...texts: string[]) => ({ type: 'message', role: 'user', content: texts.map((text) => ({ type: 'input_text', text })) });
const textOf = (input: unknown[]) => answerTo({ input }).content[0].text;

describe('answerTo', () => {
  it('answers words, a question and a command', () => {
    const note = user('<environment_context>\n  <cwd>C:\\Users\\Jörg Test</cwd>\n</environment_context>');
    expect(textOf([note, user('first message')])).toBe('mock-reply:first message');
    expect(textOf([user('first message'), note])).toBe('mock-reply:first message');

    const question = answerTo({ input: [user('ask me something')] });
    expect(question).toMatchObject({ type: 'function_call', name: 'request_user_input_async' });
    expect(JSON.parse(question.arguments)).toEqual({ questions: [{ title: QUESTION, options: ['Red', 'Blue'] }] });
    const asked = [user('ask me something'), question, { type: 'function_call_output', call_id: question.call_id, output: '{"accepted":true}' }];
    expect(textOf(asked)).not.toContain('mock-reply');
    expect(textOf([...asked, user(`Operator answered your question (q-1):\n\nQ: ${QUESTION}\nA: Blue`)])).toBe('mock-reply:answered Blue');

    const command = answerTo({ input: [user('run a command please')] });
    expect(command).toMatchObject({ type: 'custom_tool_call', namespace: 'functions', name: 'exec', input: expect.stringContaining('tools.exec_command') });
    expect(command.input).toContain('Set-Content mock-output.txt mock-output');
    const output = [{ type: 'input_text', text: 'Script completed\nOutput:\n' }, { type: 'input_text', text: 'mock-output\r\n' }];
    expect(textOf([user('run a command please'), command, { type: 'custom_tool_call_output', call_id: command.call_id, output }])).toBe('mock-reply:done mock-output');
  });
});

describe('answerTo for the reviewer of Codex', () => {
  it('allows what it asks', () => {
    const text = { format: { type: 'json_schema', schema: { type: 'object', properties: { outcome: { enum: ['allow', 'deny'] } } } } };
    expect(JSON.parse(answerTo({ input: [user('run a command please')], text }).content[0].text)).toEqual({ outcome: 'allow' });
  });
});

describe('startStandInOpenAi', () => {
  let api: Awaited<ReturnType<typeof startStandInOpenAi>>;
  beforeEach(async () => { api = await startStandInOpenAi(); });
  afterEach(() => api.close());

  it('reads a zstd body', async () => {
    const response = await fetch(`${api.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-encoding': 'zstd' },
      body: zstdCompressSync(JSON.stringify({ model: 'm', input: [user('look at this')] })),
    });
    const events = (await response.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
    expect(events.map(({ type }) => type)).toEqual(['response.created', 'response.output_item.done', 'response.completed']);
    expect(events[1].item.content).toEqual([{ type: 'output_text', text: 'mock-reply:look at this' }]);
    expect(api.requests).toMatchObject([{ model: 'm', item: events[1].item }]);
    expect((await fetch(`${api.url}/v1/models`)).status).toBe(404);
  });

  it('refuses the WebSocket with 426', async () => {
    const status = await new Promise((done, fail) => {
      httpRequest(`${api.url}/v1/responses`, { headers: { connection: 'Upgrade', upgrade: 'websocket' } }, (response) => {
        response.resume();
        done(response.statusCode);
      }).on('error', fail).end();
    });
    expect(status).toBe(426);
  });
});
