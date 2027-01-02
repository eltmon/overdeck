/** PAN-8238: what the stand-in for the Anthropic API tells first-conversation.mjs about attached files. */
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { answerTo, startStandInApi } from '../../../scripts/windows/stand-in-api.mjs';

const PICTURE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo+/w==' } };
const said = (text: string) => answerTo({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] });

describe('startStandInApi', () => {
  let api: Awaited<ReturnType<typeof startStandInApi>>;
  beforeEach(async () => { api = await startStandInApi(); });
  afterEach(() => api.close());

  it('keeps the picture of a request as it came, and nothing that the user did not send', async () => {
    const words = { type: 'text', text: 'look at this' };
    const response = await fetch(`${api.url}/v1/messages`, {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [
        { role: 'user', content: 'a text without blocks' },
        { role: 'assistant', content: [{ type: 'text', text: 'my own answer' }] },
        { role: 'user', content: [PICTURE, words] },
      ] }),
    });
    expect((await response.json()).content).toEqual([{ type: 'text', text: 'mock-reply:look at this' }]);
    expect(api.received).toEqual([{ type: 'text', text: 'a text without blocks' }, PICTURE, words]);
  });
});

/** PAN-8319: the wish of the first screen. */
describe('the game', () => {
  const wish = (text: string, folder?: string) => answerTo({ messages: [{ role: 'user', content: text }], tools: [{ name: 'Write' }] }, folder);

  it('is one file in the folder of the game, and a change writes it again under another title', () => {
    const [made] = wish('A small game with a spaceship', '/games/one');
    expect(made).toMatchObject({ type: 'tool_use', name: 'Write', input: { file_path: join('/games/one', 'index.html'), content: expect.stringContaining('<title>Space game</title>') } });
    const [changed] = wish('Make it slower', '/games/one');
    expect(changed.input.content).toContain('<title>Space game 2</title>');
  });

  it('is not made without a folder', () => {
    expect(wish('A small game with a spaceship')).toEqual([{ type: 'text', text: 'mock-reply:A small game with a spaceship' }]);
  });
});

describe('answerTo', () => {
  it.each([
    ['one line', '@/home/me/a.png\nfirst message'],
    ['two quoted lines of Windows', '@"C:/Users/Jörg Test/a.png"\r\n@"C:/Users/Jörg Test/b.txt"\r\nfirst message'],
  ])('leaves out %s that attach a file', (_what, text) => {
    expect(said(text)).toEqual([{ type: 'text', text: 'mock-reply:first message' }]);
  });

  it('keeps an @ that is not at the start', () => {
    expect(said('first message\n@later')).toEqual([{ type: 'text', text: 'mock-reply:first message\n@later' }]);
  });
});
