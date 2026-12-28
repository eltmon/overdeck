/** PAN-7670 WI-3: which lines of a Claude transcript are facts for "My questions". */
import { describe, expect, it } from 'vitest';
import { transcriptFactReader } from '../transcript-facts.js';

const AT = '2026-12-27T10:00:00.000Z';
const line = (record: object): string => JSON.stringify({ uuid: 'x1', timestamp: AT, ...record });
const assistant = (content: unknown, stopReason: string | null, extra: object = {}): string =>
  line({ type: 'assistant', message: { id: 'm1', role: 'assistant', stop_reason: stopReason, content }, ...extra });
const text = (value: string) => [{ type: 'text', text: value }];
const ask = (id: string, question = 'Which color?') =>
  assistant([{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions: [{ question, options: [] }] } }], 'tool_use');
const result = (id: string) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'Green' }] } });
const read = (source: string) => transcriptFactReader()(source, 7, null);

describe('an answer', () => {
  it('is a text that ends a turn', () => {
    expect(read(assistant(text('The disk is full. Shall I clean it?'), 'end_turn'))).toEqual({
      messageId: 'x1', position: 7, at: AT, kind: 'answer',
      answer: expect.objectContaining({ ask: { question: 'Shall I clean it?', about: ['disk', 'full', 'clean'] } }),
    });
    // A question that only points at something keeps the words above it.
    expect(read(assistant(text('The disk is full.\n\nShall I clean the cellar and the garage?'), 'end_turn'))).toMatchObject({ answer: { ask: { question: 'Shall I clean the cellar and the garage?' } } });
    expect(read(assistant(text('It goes on and on.'), 'max_tokens'))?.kind).toBe('answer');
  });

  it.each([
    ['a text before a tool call', assistant(text('I look at the disk now.'), 'tool_use')],
    ['a text that still streams', assistant(text('I look at'), null)],
    ['a subagent', assistant(text('The disk is full.'), 'end_turn', { isSidechain: true })],
    ['a usage limit', assistant(text('You have reached your limit.'), 'stop_sequence', { isApiErrorMessage: true })],
    ['a turn without a text', assistant([{ type: 'thinking', thinking: 'hm' }], 'end_turn')],
    ['a turn that never ran', line({ type: 'assistant', message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: text('No response requested.') } })],
    ['a tool result that quotes one', line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: assistant(text('quoted'), 'end_turn') }] } })],
    ['a torn line', '{"type":"assistant","stop_reason":"end_turn"'],
  ])('is not %s', (_name, source) => {
    expect(read(source)).toBeNull();
  });

  it('has the id that the parser gives a record without a uuid', () => {
    expect(read(JSON.stringify({ type: 'assistant', timestamp: AT, message: { id: 'm1', stop_reason: 'end_turn', content: text('Done.') } }))?.messageId).toBe('m1');
    expect(read(JSON.stringify({ type: 'assistant', timestamp: AT, message: { stop_reason: 'end_turn', content: text('Done.') } }))?.messageId).toBe('asst-7');
  });
});

describe('AskUserQuestion', () => {
  it('is a question until its own result', () => {
    const factOf = transcriptFactReader();
    expect(factOf(ask('t1'), 1, null)).toMatchObject({ kind: 'ask', question: 'Which color?', toolId: 't1' });
    expect(factOf(result('t2'), 2, null)).toBeNull();
    expect(factOf(result('t1'), 3, null)).toMatchObject({ kind: 'settled', toolId: 't1' });
    expect(factOf(result('t1'), 4, null)).toBeNull();
  });

  it('knows the calls of an earlier step', () => {
    expect(transcriptFactReader(['t1'])(result('t1'), 1, null)).toMatchObject({ kind: 'settled', toolId: 't1' });
  });

  it('is not a record that only names the tool', () => {
    expect(read(line({ type: 'attachment', attachment: { type: 'prompt_snapshot', tools: [{ type: 'tool_use', name: 'AskUserQuestion' }] } }))).toBeNull();
  });
});

describe('a message', () => {
  const factOf = (value: string) => transcriptFactReader()('{}', 7, { messageId: 'u1', at: AT, text: value });

  it('has the text without wrappers, at most 4000 characters', () => {
    expect(factOf('<pasted_content id="1">\nWhy is\nit slow?\n</pasted_content id="1">')).toEqual({ messageId: 'u1', position: 7, at: AT, kind: 'message', text: 'Why is\nit slow?' });
    expect(factOf('y'.repeat(9_000))).toMatchObject({ text: 'y'.repeat(4_000) });
  });

  it.each(['[Request interrupted by user]', '[Request interrupted by user for tool use]'])('%s ends the turn', (value) => {
    expect(factOf(value)).toEqual({ messageId: 'u1', position: 7, at: AT, kind: 'stopped' });
  });
});
