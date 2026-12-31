import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { splitTextIntoWindows, chunkConversationJsonl, classifyUserPayloadOrigin } from '../chunker.js';
import type { ChunkConversationJsonlOptions, ConversationChunkRecord } from '../chunker.js';

// Moved here from src/lib/conversation-search/chunker.ts, which no production code called (PAN-3958 CH-8).
async function chunkConversationJsonlFile(
  options: ChunkConversationJsonlOptions,
): Promise<ConversationChunkRecord[]> {
  const records: ConversationChunkRecord[] = [];
  for await (const record of chunkConversationJsonl(options)) records.push(record);
  return records;
}

let tmpDir: string | undefined;

function makeTmpDir(): string {
  tmpDir = mkdtempSync(join(tmpdir(), 'pan-chunker-'));
  return tmpDir;
}

function line(entry: unknown): string {
  return `${JSON.stringify(entry)}\n`;
}

function message(role: string, text: string, timestamp: string): unknown {
  return {
    type: role,
    timestamp,
    message: {
      role,
      content: [{ type: 'text', text }],
    },
  };
}

function sourceSlice(filePath: string, byteOffset: number, byteLength: number): string {
  const bytes = readFileSync(filePath);
  return bytes.subarray(byteOffset, byteOffset + byteLength).toString('utf8');
}

function jsonStringPayload(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

afterEach(() => {
  if (tmpDir) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  }
});

describe('conversation JSONL chunker', () => {
  it('emits message-boundary records with session/project/role/timestamp fields', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'session.jsonl');
    const first = line(message('user', 'hello from user', '2026-06-02T01:00:00.000Z'));
    const second = line(message('assistant', 'assistant reply', '2026-06-02T01:00:01.000Z'));
    writeFileSync(filePath, first + second);

    const chunks = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-1', projectId: 'overdeck' });

    expect(chunks).toEqual([
      expect.objectContaining({
        sessionId: 'sess-1',
        projectId: 'overdeck',
        role: 'user',
        ts: '2026-06-02T01:00:00.000Z',
        charLength: Buffer.byteLength('hello from user', 'utf8'),
        text: 'hello from user',
      }),
      expect.objectContaining({
        sessionId: 'sess-1',
        projectId: 'overdeck',
        role: 'assistant',
        ts: '2026-06-02T01:00:01.000Z',
        charLength: Buffer.byteLength('assistant reply', 'utf8'),
        text: 'assistant reply',
      }),
    ]);
    for (const chunk of chunks) {
      expect(sourceSlice(filePath, chunk.byteOffset, chunk.charLength)).toBe(jsonStringPayload(chunk.text));
    }
  });

  it('tracks raw source byte spans for escaped JSON string content', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'escaped.jsonl');
    const text = 'line one\nquoted "value" and backslash \\ done';
    writeFileSync(filePath, line(message('assistant', text, '2026-06-02T01:00:00.000Z')));

    const chunks = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-escaped', projectId: 'overdeck' });

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.text).toBe(text);
    expect(sourceSlice(filePath, chunks[0]!.byteOffset, chunks[0]!.charLength)).toBe(jsonStringPayload(text));
  });

  it('anchors offsets to the message content leaf when text collides with earlier metadata', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'collision.jsonl');
    const entry = {
      type: 'assistant',
      timestamp: '2026-06-02T01:00:00.000Z',
      summary: 'text',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'text' }],
      },
    };
    writeFileSync(filePath, line(entry));

    const chunks = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-collision', projectId: 'overdeck' });

    expect(chunks).toHaveLength(1);
    expect(sourceSlice(filePath, chunks[0]!.byteOffset, chunks[0]!.charLength)).toBe(jsonStringPayload('text'));
    expect(chunks[0]!.byteOffset).toBeGreaterThan(readFileSync(filePath, 'utf8').indexOf('summary'));
  });

  it('does not index tool-result content that has no chat-message target', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'tool-result.jsonl');
    const entry = {
      type: 'assistant',
      timestamp: '2026-06-02T01:00:00.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_result', content: 'tool output only' },
          { type: 'text', text: 'assistant text' },
        ],
      },
    };
    const topLevelToolResult = {
      type: 'tool_result',
      timestamp: '2026-06-02T01:00:01.000Z',
      message: { role: 'tool_result', content: 'top-level tool output' },
    };
    writeFileSync(filePath, line(entry) + line(topLevelToolResult));

    const chunks = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-tool-result', projectId: 'overdeck' });

    expect(chunks.map((chunk) => chunk.text)).toEqual(['assistant text']);
  });

  it('emits multipart text leaves as separate source-contiguous chunks', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'multipart.jsonl');
    const entry = {
      type: 'assistant',
      timestamp: '2026-06-02T01:00:00.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'first part' },
          { type: 'tool_use', name: 'noop' },
          { type: 'text', text: 'second part' },
        ],
      },
    };
    writeFileSync(filePath, line(entry));

    const chunks = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-multipart', projectId: 'overdeck' });

    expect(chunks.map((chunk) => chunk.text)).toEqual(['first part', 'second part']);
    for (const chunk of chunks) {
      expect(sourceSlice(filePath, chunk.byteOffset, chunk.charLength)).toBe(jsonStringPayload(chunk.text));
    }
  });

  it('splits long text into overlapping approximate token windows', () => {
    const text = Array.from({ length: 12 }, (_, i) => `w${i}`).join(' ');

    const windows = splitTextIntoWindows(text, 5, 2);

    expect(windows.map((w) => w.text)).toEqual([
      'w0 w1 w2 w3 w4',
      'w3 w4 w5 w6 w7',
      'w6 w7 w8 w9 w10',
      'w9 w10 w11',
    ]);
    expect(windows.map((w) => w.tokenCount)).toEqual([5, 5, 5, 3]);
  });

  it('keeps earlier byte offsets stable after appends and can chunk only appended bytes', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'append.jsonl');
    const first = line(message('user', 'first message', '2026-06-02T02:00:00.000Z'));
    const second = line(message('assistant', 'second message', '2026-06-02T02:00:01.000Z'));
    writeFileSync(filePath, first + second);
    const cursor = Buffer.byteLength(first + second, 'utf8');

    const beforeAppend = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-append', projectId: 'overdeck' });

    const third = line(message('user', 'third message', '2026-06-02T02:00:02.000Z'));
    appendFileSync(filePath, third);

    const afterAppend = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-append', projectId: 'overdeck' });
    const appendedOnly = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-append', projectId: 'overdeck', fromOffset: cursor });

    expect(afterAppend.slice(0, 2).map((chunk) => chunk.byteOffset)).toEqual(beforeAppend.map((chunk) => chunk.byteOffset));
    expect(appendedOnly).toEqual([
      expect.objectContaining({
        text: 'third message',
        charLength: Buffer.byteLength('third message', 'utf8'),
      }),
    ]);
    expect(sourceSlice(filePath, appendedOnly[0]!.byteOffset, appendedOnly[0]!.charLength)).toBe(jsonStringPayload('third message'));
  });

  it('ignores a trailing partial JSONL line until it is complete', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'partial.jsonl');
    const complete = line(message('user', 'complete message', '2026-06-02T03:00:00.000Z'));
    writeFileSync(filePath, `${complete}{"type":"assistant"`);

    const chunks = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-partial', projectId: 'overdeck' });

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.text).toBe('complete message');
  });

  it('indexes only messages and queued prompts, never blob or queue-operation records (PAN-5850)', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'whitelist.jsonl');
    const queued = {
      type: 'attachment',
      timestamp: '2026-12-02T00:25:28.953Z',
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        origin: { kind: 'human' },
        prompt: '@/tmp/a.png\nStarting new sessions takes a SUPER long time',
      },
    };
    const userLine = line(message('user', 'typed prompt', '2026-12-02T00:20:00.000Z'));
    const assistantLine = line(message('assistant', 'assistant reply', '2026-12-02T00:21:00.000Z'));
    const blobLine = line({ type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: 'copy of a request' }] } });
    const queueOpLine = line({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-12-02T00:25:28.000Z', content: 'queued text' });
    const queuedLine = line(queued);
    writeFileSync(filePath, userLine + assistantLine + blobLine + queueOpLine + queuedLine);

    const chunks = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-whitelist', projectId: 'overdeck' });

    expect(chunks).toHaveLength(3);
    const blobStart = Buffer.byteLength(userLine + assistantLine, 'utf8');
    const blobEnd = blobStart + Buffer.byteLength(blobLine, 'utf8');
    for (const chunk of chunks) {
      expect(chunk.byteOffset < blobStart || chunk.byteOffset >= blobEnd).toBe(true);
    }
    expect(chunks.map((chunk) => [chunk.role, chunk.origin])).toEqual([
      ['user', 'prompt'],
      ['assistant', null],
      ['user', 'prompt'],
    ]);

    const queuedChunk = chunks[2]!;
    const queuedLineStart = Buffer.byteLength(userLine + assistantLine + blobLine + queueOpLine, 'utf8');
    expect(queuedChunk).toEqual(expect.objectContaining({
      role: 'user',
      ts: '2026-12-02T00:25:28.953Z',
      origin: 'prompt',
      text: 'Starting new sessions takes a SUPER long time',
    }));
    expect(queuedChunk.byteOffset).toBeGreaterThan(queuedLineStart);
    expect(queuedChunk.byteOffset).toBeLessThan(queuedLineStart + Buffer.byteLength(queuedLine, 'utf8'));
    expect(readFileSync(filePath).subarray(queuedChunk.byteOffset, queuedChunk.byteOffset + 8).toString('utf8')).toBe('Starting');
    expect(sourceSlice(filePath, queuedChunk.byteOffset, queuedChunk.charLength)).toBe(jsonStringPayload(queuedChunk.text));
  });

  it('does not index a queued_command that is not a prompt', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'queued-notification.jsonl');
    writeFileSync(filePath, line({
      type: 'attachment',
      timestamp: '2026-12-02T00:25:28.953Z',
      attachment: {
        type: 'queued_command',
        commandMode: 'task-notification',
        prompt: '<task-notification>done</task-notification>',
      },
    }));

    const chunks = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-queued-note', projectId: 'overdeck' });

    expect(chunks).toEqual([]);
  });

  it('reads a queued prompt given as a text-block array', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'queued-array.jsonl');
    writeFileSync(filePath, line({
      type: 'attachment',
      timestamp: '2026-12-02T00:26:00.000Z',
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        prompt: [{ type: 'text', text: 'array form prompt' }],
      },
    }));

    const chunks = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-queued-array', projectId: 'overdeck' });

    expect(chunks.map((chunk) => [chunk.text, chunk.origin])).toEqual([['array form prompt', 'prompt']]);
    expect(sourceSlice(filePath, chunks[0]!.byteOffset, chunks[0]!.charLength)).toBe('array form prompt');
  });

  it('emits no chunk for a user payload made only of attachment reference lines', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'attachment-only.jsonl');
    writeFileSync(filePath, line(message('user', '@/tmp/a.png\n@"C:/Users/Jörg Test/b.png"  \n', '2026-12-02T00:27:00.000Z')));

    const chunks = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-attach-only', projectId: 'overdeck' });

    expect(chunks).toEqual([]);
  });

  it('tags every window of a long injected payload as injected', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'task-notification.jsonl');
    const words = Array.from({ length: 1_198 }, (_, i) => `w${i}`).join(' ');
    const text = `<task-notification> ${words} </task-notification>`;
    writeFileSync(filePath, line(message('user', text, '2026-12-02T00:28:00.000Z')));

    const chunks = await chunkConversationJsonlFile({ filePath, sessionId: 'sess-long-injected', projectId: 'overdeck' });

    expect(chunks).toHaveLength(3);
    expect(chunks.map((chunk) => chunk.origin)).toEqual(['injected', 'injected', 'injected']);
  });

  it('tags user chunks of a subagent transcript as injected', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'subagent.jsonl');
    writeFileSync(filePath, line(message('user', 'do the subtask', '2026-12-02T00:29:00.000Z')));

    const chunks = await chunkConversationJsonlFile({
      filePath, sessionId: 'sess-sub', projectId: 'overdeck', parentSessionId: 'parent-session',
    });

    expect(chunks.map((chunk) => chunk.origin)).toEqual(['injected']);
  });

  describe('classifyUserPayloadOrigin', () => {
    const cases: Array<[string, Parameters<typeof classifyUserPayloadOrigin>[0], 'prompt' | 'injected']> = [
      ['rule 1: subagent transcript', { text: 'hello', parentSessionId: 'parent' }, 'injected'],
      ['rule 2: isMeta', { text: 'hello', parentSessionId: null, record: { isMeta: true } }, 'injected'],
      ['rule 3: isSidechain', { text: 'hello', parentSessionId: null, record: { isSidechain: true } }, 'injected'],
      ['rule 4: non-human origin kind', { text: 'hello', parentSessionId: null, record: { origin: { kind: 'task-notification' } } }, 'injected'],
      ['rule 4: human origin kind', { text: 'hello', parentSessionId: null, record: { origin: { kind: 'human' } } }, 'prompt'],
      ['rule 5: system prompt source', { text: 'hello', parentSessionId: null, record: { promptSource: 'system' } }, 'injected'],
      ['rule 6: task notification', { text: '<task-notification>done</task-notification>', parentSessionId: null }, 'injected'],
      ['rule 6: system reminder after whitespace', { text: '  \n<system-reminder>x', parentSessionId: null }, 'injected'],
      ['rule 6: overdeck comment', { text: '<!-- overdeck:kickoff -->', parentSessionId: null }, 'injected'],
      ['rule 6: continued session', { text: 'This session is being continued from a previous conversation', parentSessionId: null }, 'injected'],
      ['rule 6: slash command', { text: '<command-name>/clear</command-name>', parentSessionId: null }, 'injected'],
      ['rule 6: local command output', { text: '<local-command-stdout>ok</local-command-stdout>', parentSessionId: null }, 'injected'],
      ['rule 6: caveat', { text: 'Caveat: The messages below were generated', parentSessionId: null }, 'injected'],
      ['rule 6: interrupt marker', { text: '[Request interrupted by user]', parentSessionId: null }, 'injected'],
      ['rule 6: pasted memory context', { text: '<pasted_content id="7629">\n<overdeck-memory-context format="json">', parentSessionId: null }, 'injected'],
      ['rule 7: kickoff pointer', { text: 'Please read /home/me/proj/.overdeck/agents/agent-pan-1/kickoff.md and start', parentSessionId: null }, 'injected'],
      ['rule 8: typed sentence', { text: 'Starting new sessions takes a SUPER long time', parentSessionId: null }, 'prompt'],
      ['rule 8: pasted plain text', { text: '<pasted_content id="1">\nsome logs', parentSessionId: null }, 'prompt'],
    ];

    it.each(cases)('%s', (_label, input, expected) => {
      expect(classifyUserPayloadOrigin(input)).toBe(expected);
    });
  });
});
