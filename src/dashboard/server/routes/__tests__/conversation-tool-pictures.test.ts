/** PAN-7375: one picture of a tool result, served from real transcript files. */
import type * as FsPromises from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-7375-home-'));
process.env.OVERDECK_HOME = TEST_HOME;

const reads = vi.hoisted(() => [] as Array<{ path: string; bytes: number }>);
const files = vi.hoisted(() => ({ conversation: '', agent: '', subagent: '' }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const read = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
      Object.assign(handle, {
        read: async (...a: unknown[]) => {
          const result = await read(...a);
          reads.push({ path: String(args[0]), bytes: result.bytesRead });
          return result;
        },
      });
      return handle;
    },
  };
});
vi.mock('../../services/conversation-message-door.js', () => ({
  conversationReadDependencies: { resolveSessionFile: async () => files.conversation || null },
}));
vi.mock('../agents/shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/shared.js')>()),
  getAgentWorkspace: async () => '/workspace/feature-pan-1',
}));
vi.mock('../../../../lib/agents/transcript-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/transcript-resolver.js')>()),
  listAgentTranscriptCandidates: async () => (files.agent ? [{ kind: 'claude', path: files.agent }] : []),
}));
vi.mock('../../services/agent-subagents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agent-subagents.js')>()),
  resolveAgentSubagentTranscript: async (_id: string, _workspace: string, subagentId: string) =>
    (subagentId === 'abc123' ? { kind: 'claude', path: files.subagent } : null),
}));

const { createConversation } = await import('../../../../lib/overdeck/conversations.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { subagentTranscriptPath } = await import('../../services/conversation/subagents.js');
const { PICTURE_READ_MAX_BYTES, readToolPicture } = await import('../../services/conversation/tool-pictures.js');
const { conversationToolPictureRoutes } = await import('../conversation-tool-pictures.js');

const AT = '2026-12-24T10:00:00.000Z';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const GIF = Buffer.from('GIF89a......');
const WEBP = Buffer.from('RIFF\x10\0\0\0WEBPVP8 ', 'latin1');

const line = (record: object): string => `${JSON.stringify(record)}\n`;
const prompt = line({ type: 'user', uuid: 'u0', timestamp: AT, message: { role: 'user', content: 'look at the picture' } });
const call = (id: string, filePath = '/p/shot.png') => line({
  type: 'assistant', uuid: `a-${id}`, timestamp: AT,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: filePath } }] },
});
const picture = (bytes: Buffer, mediaType = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type: mediaType, data: bytes.toString('base64') } });
const result = (id: string, ...content: object[]) => line({
  type: 'user', uuid: `r-${id}`, timestamp: AT, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
});

const NAME = 'picture-conv';
createConversation({ name: NAME, tmuxSession: `conv-${NAME}`, cwd: TEST_HOME, title: NAME, model: 'claude-sonnet-5' });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-7375-transcripts-'));
  Object.assign(files, { conversation: join(dir, 'session.jsonl'), agent: '', subagent: '' });
  reads.length = 0;
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});
afterAll(() => {
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(TEST_HOME, { recursive: true, force: true });
});

async function get(path: string, origin?: string) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { headers: origin ? { Origin: origin } : {} }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(conversationToolPictureRoutes), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ) as unknown as Effect.Effect<{ status: number; headers: Record<string, string>; body: { body: Uint8Array } }>);
  return { status: response.status, headers: response.headers, bytes: Buffer.from(response.body.body) };
}
const url = (id: string, index: number | string, query = '') => `/api/conversations/${NAME}/tool-body/${encodeURIComponent(id)}/pictures/${index}${query}`;

async function expectNotFound(path: string): Promise<void> {
  const response = await get(path);
  expect(response.status, path).toBe(404);
  expect(JSON.parse(response.bytes.toString()), path).toEqual({ error: 'Picture not found' });
}

describe('GET /api/conversations/:name/tool-body/:toolUseId/pictures/:index', () => {
  it('returns the second of two pictures with its own type, past an SVG', async () => {
    await writeFile(files.conversation, prompt + call('t1') + result('t1', picture(PNG), picture(Buffer.from('<svg/>'), 'image/svg+xml'), picture(JPEG, 'image/jpeg')));

    const response = await get(url('t1', 1));

    expect(response.status).toBe(200);
    expect(response.bytes).toEqual(JPEG);
    expect(response.headers).toMatchObject({
      'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=3600',
    });
  });

  it('serves the type of the bytes, not the declared one', async () => {
    await writeFile(files.conversation, call('t1') + result('t1', picture(GIF), picture(WEBP), picture(PNG, 'image/jpeg')));

    expect((await get(url('t1', 0))).headers['content-type']).toBe('image/gif');
    expect((await get(url('t1', 1))).headers['content-type']).toBe('image/webp');
    expect((await get(url('t1', 2))).headers['content-type']).toBe('image/png');
  });

  it('still returns the picture when the file that the agent read is deleted', async () => {
    const shot = join(dir, 'shot.png');
    await writeFile(shot, PNG);
    await writeFile(files.conversation, call('t1', shot) + result('t1', picture(PNG)));
    await rm(shot);

    expect((await get(url('t1', 0))).bytes).toEqual(PNG);
  });

  it('finds it with a right, a wrong and an unusable seq', async () => {
    await writeFile(files.conversation, prompt + call('t0') + result('t0', picture(JPEG)) + call('t1') + result('t1', picture(PNG)));
    const right = Buffer.byteLength(prompt + call('t0') + result('t0', picture(JPEG)));
    const size = (await stat(files.conversation)).size;

    for (const seq of [right, 0, 3, prompt.length, size, size + 100, 'x']) {
      // The read before is shared for five seconds, so another record is asked for in between.
      await get(url('t0', 0));
      expect((await get(url('t1', 0, `?seq=${seq}`))).bytes, String(seq)).toEqual(PNG);
    }
  });

  it('reads from the call on when seq is right', async () => {
    const before = prompt.repeat(20_000);
    await writeFile(files.conversation, before + call('t1') + result('t1', picture(PNG)));

    expect((await get(url('t1', 0, `?seq=${Buffer.byteLength(before)}`))).bytes).toEqual(PNG);

    expect(reads.reduce((total, read) => total + read.bytes, 0)).toBeLessThan(before.length / 2);
  });

  it('finds a result that was written before its call', async () => {
    await writeFile(files.conversation, result('t1', picture(PNG)) + call('t1'));
    const seq = Buffer.byteLength(result('t1', picture(PNG)));

    expect((await get(url('t1', 0, `?seq=${seq}`))).bytes).toEqual(PNG);
  });

  it('returns a picture of a subagent with agentId', async () => {
    await writeFile(files.conversation, prompt);
    const subagent = subagentTranscriptPath(files.conversation, 'abc123')!;
    await mkdir(dirname(subagent), { recursive: true });
    await writeFile(subagent, call('t1') + result('t1', picture(PNG)));

    expect((await get(url('t1', 0, '?agentId=abc123'))).bytes).toEqual(PNG);
    await expectNotFound(url('t1', 0));
    await expectNotFound(url('t1', 0, '?agentId=..%2F..%2Fx'));
  });

  it('returns a Codex picture, with its call and without it', async () => {
    const item = (payload: object) => line({ type: 'response_item', timestamp: AT, payload });
    const output = (bytes: Buffer) => [{ type: 'input_text', text: 'shot' }, { type: 'input_image', image_url: `data:image/png;base64,${bytes.toString('base64')}` }];
    const head = item({ type: 'function_call', name: 'view_image', arguments: '{}', call_id: 'call_1' })
      + item({ type: 'function_call_output', call_id: 'call_1', output: output(PNG) });
    await writeFile(files.conversation, head + item({ type: 'custom_tool_call_output', call_id: 'call_gone', output: output(JPEG) }));

    expect((await get(url('call_1', 0, '?seq=0'))).bytes).toEqual(PNG);
    expect((await get(url(`codex-tool-out-@${Buffer.byteLength(head)}`, 0))).bytes).toEqual(JPEG);
    await expectNotFound(url('codex-tool-out-@0', 0));
    await expectNotFound(url('codex-tool-out-@5', 0));
  });

  it('returns a pi picture by the id of its result record', async () => {
    await writeFile(files.conversation, line({
      type: 'message', id: 'm2', timestamp: AT,
      message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }] },
    }));

    expect((await get(url('m2', 0, '?seq=1'))).bytes).toEqual(PNG);
    await expectNotFound(url('c1', 0));
  });

  it('returns a Kimi blob from the folder beside the wire file, and only by a hash', async () => {
    const hash = 'ab'.repeat(32);
    const output = [hash, '../secret', 'cd'.repeat(32), hash.toUpperCase()].map((name) => ({ type: 'image_url', imageUrl: { url: `blobref:image/png;${name}` } }));
    await writeFile(files.conversation, line({ type: 'context.append_loop_event', time: 1, event: { type: 'tool.result', toolCallId: 'k1', result: { output } } }));
    await mkdir(join(dir, 'blobs'));
    await writeFile(join(dir, 'blobs', hash), PNG);
    await writeFile(join(dir, 'blobs', hash.toUpperCase()), PNG);
    await writeFile(join(dir, 'secret'), PNG);

    expect((await get(url('k1', 0, '?seq=2'))).bytes).toEqual(PNG);
    await expectNotFound(url('k1', 1));
    await expectNotFound(url('k1', 2));
    await expectNotFound(url('k1', 3));
  });

  it('answers 404 for bytes that are no picture, an unknown call, a bad index and another conversation', async () => {
    await writeFile(files.conversation, 'not json with t1\n' + call('t1') + result('t1', picture(Buffer.from('<html><script>alert(1)</script>')), picture(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))));

    for (const path of [url('t1', 0), url('t1', 1), url('t1', 2), url('t1', -1), url('t1', '0x0'), url('t1', 'length'), url('unknown', 0), url('%', 0)]) await expectNotFound(path);
    files.conversation = '';
    await expectNotFound(url('t1', 0));
    await expectNotFound('/api/conversations/no-such-conversation/tool-body/t1/pictures/0');
  });

  it('answers 404 for a record over 32 MiB', async () => {
    const big = Buffer.alloc(Math.ceil((PICTURE_READ_MAX_BYTES * 3) / 4));
    PNG.copy(big);
    await writeFile(files.conversation, call('t1') + result('t1', picture(big)));

    await expectNotFound(url('t1', 0));
  });

  it('refuses a foreign origin', async () => {
    await writeFile(files.conversation, call('t1') + result('t1', picture(PNG)));

    expect((await get(url('t1', 0), 'https://evil.example')).status).toBe(403);
  });
});

describe('requests for the pictures of one record', () => {
  const opens = () => reads.filter((read) => read.path === files.conversation);

  it('read the transcript once when they come together', async () => {
    await writeFile(files.conversation, prompt + call('t1') + result('t1', picture(PNG), picture(JPEG), picture(GIF)));

    const responses = await Promise.all([0, 1, 2].map((index) => get(url('t1', index))));

    expect(responses.map((response) => response.bytes)).toEqual([PNG, JPEG, GIF]);
    expect(opens()).toHaveLength(1);
    expect(opens()[0]!.bytes).toBe((await stat(files.conversation)).size);
  });

  it('read it again after five seconds', async () => {
    await writeFile(files.conversation, call('t1') + result('t1', picture(PNG)));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const read = () => readToolPicture(files.conversation, { toolUseId: 't1', index: 0 });

    await read();
    vi.advanceTimersByTime(4_999);
    await read();
    expect(opens()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await read();
    expect(opens()).toHaveLength(2);
  });

  it('do not keep a miss', async () => {
    await writeFile(files.conversation, call('t1'));
    await expectNotFound(url('t1', 0));

    await writeFile(files.conversation, call('t1') + result('t1', picture(PNG)));

    expect((await get(url('t1', 0))).bytes).toEqual(PNG);
  });
});

describe('GET /api/agents/:id/conversation/tool-body/:toolUseId/pictures/:index', () => {
  const agentUrl = (id: string, query = '') => `/api/agents/agent-pan-1/conversation/tool-body/${id}/pictures/0${query}`;

  it('returns a picture of the agent and, with subagentId, of its subagent', async () => {
    files.agent = join(dir, 'agent.jsonl');
    files.subagent = join(dir, 'agent-abc123.jsonl');
    await writeFile(files.agent, call('t1') + result('t1', picture(PNG)));
    await writeFile(files.subagent, call('t2') + result('t2', picture(JPEG)));

    expect((await get(agentUrl('t1'))).bytes).toEqual(PNG);
    expect((await get(agentUrl('t2', '?subagentId=abc123&seq=0'))).bytes).toEqual(JPEG);
    await expectNotFound(agentUrl('t2'));
    await expectNotFound(agentUrl('t2', '?subagentId=other'));
    await expectNotFound(agentUrl('t2', '?subagentId=..%2Fabc123'));
  });

  it('answers 404 for an agent without a transcript', async () => {
    await expectNotFound(agentUrl('t1'));
  });
});
