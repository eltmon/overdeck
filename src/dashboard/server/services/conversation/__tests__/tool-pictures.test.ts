import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseCodexConversationMessages } from '../../codex-conversation-parser.js';
import { parseKimiConversationMessages } from '../../kimi-conversation-parser.js';
import { parsePiConversationMessages } from '../../pi-conversation-parser.js';
import { parsePrimeAgentConversationMessages } from '../../prime-agent-conversation-parser.js';
import { parseConversationMessages } from '../parser.js';
import { pictureBlocks, toolPictures } from '../tool-pictures.js';
import { selectInitialWindow } from '../window.js';

const AT = '2026-12-24T10:00:00.000Z';
const BYTES = Buffer.from('a picture of 25 bytes ...');
const BASE64 = BYTES.toString('base64');
const DIMENSIONS = { originalWidth: 1920, originalHeight: 2160, displayWidth: 1817, displayHeight: 2044 };

const claudePicture = (mediaType = 'image/jpeg', data = BASE64) => ({ type: 'image', source: { type: 'base64', media_type: mediaType, data } });
const claudeCall = (id = 'toolu_1') => ({
  type: 'assistant', uuid: `a-${id}`, timestamp: AT,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/p/shot.jpg' } }] },
});
const claudeResult = (content: unknown, toolUseResult?: unknown, id = 'toolu_1') => ({
  type: 'user', uuid: `r-${id}`, timestamp: AT, toolUseResult,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
});

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'overdeck-tool-pictures-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function transcript(...records: object[]): Promise<string> {
  const file = join(dir, 'transcript.jsonl');
  await writeFile(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
  return file;
}

describe('pictureBlocks', () => {
  it('lists PNG, JPEG, GIF and WebP blocks in order and nothing else', () => {
    const blocks = pictureBlocks([
      { type: 'text', text: 'data:image/png;base64,AAAA' },
      claudePicture('image/png', 'AAAA'),
      claudePicture('image/svg+xml', 'BBBB'),
      { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
      claudePicture('image/jpg', 'CCCC'),
      { type: 'image', data: 'DDDD', mimeType: 'image/webp' },
      null,
    ]);

    expect(blocks).toEqual([
      { mediaType: 'image/png', source: 'AAAA' },
      { mediaType: 'image/jpeg', source: 'CCCC' },
      { mediaType: 'image/webp', source: 'DDDD' },
    ]);
  });

  it('gives the same list for a Codex data URL and for its placeholder', () => {
    const image = (image_url: string) => ({ type: 'input_image', image_url });

    const raw = pictureBlocks([image(`data:image/png;base64,${BASE64}`), image('data:image/svg+xml;base64,AAAA'), image('data:image/gif;base64,AAAA')]);
    const scrubbed = pictureBlocks([image('[image: png, 1 KB]'), image('[image: svg+xml, 1 KB]'), image('[image: gif, 1 KB]')]);

    expect(raw.map((block) => block.mediaType)).toEqual(['image/png', 'image/gif']);
    expect(scrubbed.map((block) => block.mediaType)).toEqual(['image/png', 'image/gif']);
  });

  it.each([undefined, null, 'data:image/png;base64,AAAA', {}, []])('has no picture in %j', (content) => {
    expect(pictureBlocks(content)).toEqual([]);
    expect(toolPictures(content)).toBeUndefined();
  });
});

describe('the pictures of a tool row', () => {
  it('has the type, the byte size and the original pixel size of a Claude Read', async () => {
    const file = await transcript(claudeCall(), claudeResult([claudePicture()], { type: 'image', file: { dimensions: DIMENSIONS } }));

    const { workLog } = await parseConversationMessages(file);

    expect(workLog).toHaveLength(1);
    expect(workLog[0]).toMatchObject({ id: 'toolu_1', label: 'Read' });
    expect(workLog[0]!.pictures).toEqual([{ mediaType: 'image/jpeg', bytes: 25, width: 1920, height: 2160 }]);
  });

  it('is the same when the result comes before its call', async () => {
    const file = await transcript(claudeResult([claudePicture()], { file: { dimensions: DIMENSIONS } }), claudeCall());

    const { workLog } = await parseConversationMessages(file);

    expect(workLog.map((row) => row.pictures)).toEqual([[{ mediaType: 'image/jpeg', bytes: 25, width: 1920, height: 2160 }]]);
  });

  it('comes without a message for the note that Claude Code writes after it', async () => {
    const note = (isMeta: boolean, uuid: string) => ({
      type: 'user', uuid, timestamp: AT, ...(isMeta ? { isMeta } : {}),
      message: { role: 'user', content: '[Image: original 1920x2160, displayed at 1817x2044. Multiply coordinates by 1.06 to map to original image.]' },
    });
    const file = await transcript(claudeCall(), claudeResult([claudePicture()], { file: { dimensions: DIMENSIONS } }), note(true, 'note'), note(false, 'typed'));

    const { messages, workLog } = await parseConversationMessages(file);

    expect(messages.map((message) => message.id)).toEqual(['typed']);
    expect(workLog.map((row) => row.pictures)).toEqual([[{ mediaType: 'image/jpeg', bytes: 25, width: 1920, height: 2160 }]]);
  });

  it('has two pictures in order, without the SVG between them and without a pixel size', async () => {
    const file = await transcript(claudeCall(), claudeResult(
      [claudePicture('image/png'), claudePicture('image/svg+xml'), claudePicture('image/webp', 'AAAA')],
      { file: { dimensions: DIMENSIONS } },
    ));

    const { workLog } = await parseConversationMessages(file);

    expect(workLog[0]!.pictures).toEqual([{ mediaType: 'image/png', bytes: 25 }, { mediaType: 'image/webp', bytes: 3 }]);
  });

  it('has no pictures field when the result is text', async () => {
    const file = await transcript(claudeCall(), claudeResult([{ type: 'text', text: 'hello' }]));

    const { workLog } = await parseConversationMessages(file);

    expect(workLog[0]).not.toHaveProperty('pictures');
  });

  it('never carries the picture data on the wire', async () => {
    const file = await transcript(claudeCall(), claudeResult([claudePicture()], { file: { base64: BASE64, dimensions: DIMENSIONS } }));

    const json = JSON.stringify(selectInitialWindow(await parseConversationMessages(file)));

    expect(json).toContain('"pictures":[{"mediaType":"image/jpeg","bytes":25,"width":1920,"height":2160}]');
    expect(json).not.toContain(BASE64);
  });

  it('is read from a Codex output, with its call and without it', async () => {
    const output = [{ type: 'input_text', text: 'shot' }, { type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(3000).toString('base64')}` }];
    const item = (payload: object) => ({ type: 'response_item', timestamp: AT, payload });
    const file = await transcript(
      item({ type: 'function_call', name: 'view_image', arguments: '{}', call_id: 'call_1' }),
      item({ type: 'function_call_output', call_id: 'call_1', output }),
      item({ type: 'custom_tool_call_output', call_id: 'call_gone', output }),
    );

    const { workLog } = await parseCodexConversationMessages(file);

    expect(workLog.map((row) => row.label)).toEqual(['view_image', 'Tool result']);
    expect(workLog.map((row) => row.pictures)).toEqual([[{ mediaType: 'image/png', bytes: 3072 }], [{ mediaType: 'image/png', bytes: 3072 }]]);
  });

  it.each([['pi', parsePiConversationMessages], ['Prime Agent', parsePrimeAgentConversationMessages]])('is read from a %s result that is only a picture', async (_name, parse) => {
    const message = (id: string, body: object) => ({ type: 'message', id, timestamp: AT, message: body });
    const file = await transcript(
      message('m1', { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/p/shot.png' } }] }),
      message('m2', { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'image', data: BASE64, mimeType: 'image/png' }] }),
    );

    const { workLog } = await parse(file);

    expect(workLog).toHaveLength(1);
    expect(workLog[0]).toMatchObject({ id: 'm2', label: 'read', toolInput: { path: '/p/shot.png' }, pictures: [{ mediaType: 'image/png', bytes: 25 }] });
  });

  it('is read from a Kimi blob reference, without a byte size', async () => {
    const event = (body: object) => ({ type: 'context.append_loop_event', time: Date.parse(AT), event: body });
    const file = await transcript(
      event({ type: 'tool.call', toolCallId: 't1', name: 'ReadMediaFile', args: { path: '/p/shot.png' } }),
      event({ type: 'tool.result', toolCallId: 't1', result: { output: [
        { type: 'text', text: '<image path="/p/shot.png">' },
        { type: 'image_url', imageUrl: { url: `blobref:image/jpeg;${'ab'.repeat(32)}` } },
      ] } }),
    );

    const { workLog } = await parseKimiConversationMessages(file);

    expect(workLog).toHaveLength(1);
    expect(workLog[0]!.pictures).toEqual([{ mediaType: 'image/jpeg' }]);
  });
});
