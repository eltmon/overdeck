import { appendFileSync, mkdtempSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TRANSCRIPT_FIXTURES, TRANSCRIPT_KINDS, writeTranscript } from '../../../../lib/conversation-search/__tests__/transcript-fixtures.js';
import { chunkTranscript, planTranscriptIndex, type OtherTranscriptKind } from '../../../../lib/conversation-search/transcript-messages.js';
import { getCachedMessages } from '../../../../lib/overdeck/conversation-reads.js';
import { readRowsBefore } from '../conversation/codex-transcript-ranges.js';
import { resolveHarnessMessageLocator } from '../harness-message-locator.js';

const OTHER_KINDS = TRANSCRIPT_KINDS.filter((kind): kind is OtherTranscriptKind => kind !== 'claude-jsonl');
/** Longer than one search window. */
const LONG = Array.from({ length: 1_200 }, (_, index) => `word${index}`).join(' ');

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'pan-harness-locator-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

const locate = (kind: OtherTranscriptKind, filePath: string, byteOffset: number) => resolveHarnessMessageLocator({
  kind, filePath, byteOffset, readShownMessages: async () => (await getCachedMessages(filePath, false)).messages,
});

async function chunksOf(filePath: string) {
  const chunks = [];
  for await (const chunk of chunkTranscript({ filePath, plan: await planTranscriptIndex(filePath), fromOffset: 0 })) chunks.push(chunk);
  return chunks;
}

describe.each(OTHER_KINDS)('%s', (kind) => {
  it('gives every indexed chunk the id of the shown message that has its text', async () => {
    const { user, answer } = TRANSCRIPT_FIXTURES[kind];
    // The same question twice: the text alone does not tell the two apart.
    const filePath = writeTranscript(kind, home, 'conv-one', user('Say it again') + answer('First answer') + user('Say it again') + answer(`Second answer ${LONG}`));
    const { messages } = await getCachedMessages(filePath, false);
    const chunks = await chunksOf(filePath);
    expect(chunks.length).toBeGreaterThan(4);

    const found: string[] = [];
    for (const chunk of chunks) {
      const locator = await locate(kind, filePath, chunk.byteOffset);
      const message = messages.find(({ id }) => id === locator?.messageId);
      expect(message?.role).toBe(chunk.role);
      expect(message?.text).toContain(chunk.text.slice(0, 12));
      if (found.at(-1) !== message!.id) found.push(message!.id);
    }
    expect(found).toEqual(messages.filter(({ role }) => role !== 'system').map(({ id }) => id));
  });

  it('finds nothing when the transcript was cut before the message', async () => {
    const { head, user, answer } = TRANSCRIPT_FIXTURES[kind];
    const kept = head + user('A question');
    const filePath = writeTranscript(kind, home, 'conv-one', user('A question') + answer('An answer'));
    const hit = (await chunksOf(filePath)).at(-1)!;
    truncateSync(filePath, Buffer.byteLength(kept));
    expect(await locate(kind, filePath, hit.byteOffset)).toBeNull();
  });

  it('finds nothing past the end or in a line without a message', async () => {
    const filePath = writeTranscript(kind, home, 'conv-one', '');
    expect(await locate(kind, filePath, 10_000_000)).toBeNull();
    expect(await locate(kind, filePath, 0)).toBeNull();
  });
});

describe('a message the chat view does not show', () => {
  it('is not found when the counted message has another text', async () => {
    const filePath = writeTranscript('kimi-wire-jsonl', home, 'conv-one', TRANSCRIPT_FIXTURES['kimi-wire-jsonl'].user('One thing'));
    const [chunk] = await chunksOf(filePath);
    const locator = await resolveHarnessMessageLocator({
      kind: 'kimi-wire-jsonl', filePath, byteOffset: chunk!.byteOffset,
      readShownMessages: async () => [{ ...(await getCachedMessages(filePath, false)).messages[0]!, text: 'Another thing' }],
    });
    expect(locator).toBeNull();
  });
});

describe('a long Codex rollout', () => {
  it('gives an early message the id it has in the older page read from disk', async () => {
    const { user, answer } = TRANSCRIPT_FIXTURES['codex-rollout-jsonl'];
    const filePath = writeTranscript('codex-rollout-jsonl', home, 'conv-one', user('The early needle'));
    const mebibyte = 'x'.repeat(1024 * 1024);
    for (let index = 0; index < 20; index += 1) appendFileSync(filePath, answer(mebibyte));
    const { messages, historyStartOffset } = await getCachedMessages(filePath, false);
    expect(historyStartOffset).toBeGreaterThan(0);

    const early = TRANSCRIPT_FIXTURES['codex-rollout-jsonl'].head.length;
    const locator = await locate('codex-rollout-jsonl', filePath, early);
    expect(messages.some(({ id }) => id === locator!.messageId)).toBe(false);
    const older = await readRowsBefore(filePath, early + user('The early needle').length, 1);
    expect(older.messages.map(({ id, text }) => [id, text])).toEqual([[locator!.messageId, 'The early needle']]);
  });
});
