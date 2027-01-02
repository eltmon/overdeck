/** PAN-8319: what Claude Code writes when the provider refuses a request is marked, so no view takes it for an answer. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import { parseConversationMessages } from '../parser.js';

it('marks the message of an API error, and no other', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'overdeck-parser-api-error-'));
  try {
    const line = (type: string, text: string, more: object = {}) => JSON.stringify({
      ...more, type, uuid: text, timestamp: '2027-01-02T10:00:00.000Z',
      message: { role: type, content: [{ type: 'text', text }], ...(type === 'assistant' ? { stop_reason: 'end_turn' } : {}) },
    });
    const file = join(folder, 'session.jsonl');
    writeFileSync(file, `${[
      line('user', 'A game'), line('assistant', 'API Error: 500', { isApiErrorMessage: true }), line('user', 'Again'), line('assistant', 'Done.'),
    ].join('\n')}\n`);
    const { messages } = await parseConversationMessages(file);
    expect(messages.map(({ text, apiError }) => [text, apiError])).toEqual([
      ['A game', undefined], ['API Error: 500', true], ['Again', undefined], ['Done.', undefined],
    ]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
