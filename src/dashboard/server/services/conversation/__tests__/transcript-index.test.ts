/** PAN-7161: a transcript is indexed once, then only where it grew, and its outline matches the parser. */
import { appendFile, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OUTLINE_PREVIEW_CHARS, userMessagePreview } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const starts = vi.hoisted(() => [] as number[]);
vi.mock('../../../../../lib/costs/transcript-line-stream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../lib/costs/transcript-line-stream.js')>();
  return {
    ...actual,
    streamCompleteLines: (...args: Parameters<typeof actual.streamCompleteLines>) => {
      starts.push(args[2]?.startOffset ?? 0);
      return actual.streamCompleteLines(...args);
    },
  };
});

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { withMessageKinds } = await import('../../../../../lib/overdeck/message-kinds.js');
const { parseEntireConversation } = await import('../parser.js');
const { listTranscriptFacts } = await import('../transcript-facts.js');
const { INDEX_VERSION, listTranscriptOutline, updateTranscriptIndex } = await import('../transcript-index.js');

let dir: string;
let file: string;
const db = () => getOverdeckDatabase(join(dir, 'overdeck.db'));
const line = (record: object): string => `${JSON.stringify(record)}\n`;
const at = (i: number): string => new Date(Date.UTC(2026, 11, 23) + i * 1000).toISOString();
const user = (i: number, content: unknown, extra: object = {}): string =>
  line({ type: 'user', uuid: `u${i}`, timestamp: at(i), message: { role: 'user', content }, ...extra });
const answer = (i: number): string =>
  line({ type: 'assistant', uuid: `a${i}`, timestamp: at(i), message: { id: `m${i}`, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `answer to the "user" ${i}` }] } });

const IMAGE_NOTE = '[Image: original 1920x2160, displayed at 1817x2044. Multiply coordinates by 1.06 to map to original image.]';

/** Runs steps until the index is complete and returns how many there were. */
async function index(stepBytes?: number): Promise<number> {
  for (let steps = 1; ; steps++) {
    if ((await updateTranscriptIndex(file, { stepBytes, db: db() })).complete) return steps;
    if (steps > 1_000) throw new Error('the index makes no progress');
  }
}
const outline = (after?: number) => listTranscriptOutline(file, after, db());
const facts = () => listTranscriptFacts(db(), file);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-7161-index-'));
  file = join(dir, 'session.jsonl');
  starts.length = 0;
});
afterEach(async () => {
  closeOverdeckDatabase();
  await rm(dir, { recursive: true, force: true });
});

describe('the outline of a transcript', () => {
  const transcript = [
    user(0, 'first prompt é'),
    answer(1),
    user(2, [{ type: 'text', text: 'two' }, { type: 'text', text: '<system-reminder>hidden</system-reminder>' }, { type: 'text', text: 'blocks' }]),
    user(3, [{ type: 'tool_result', tool_use_id: 't', content: 'no message' }]),
    '\n',
    'not json but "user"\n',
    user(4, '<system-reminder>not shown</system-reminder>'),
    user(5, 'a reminder from the harness', { isMeta: true }),
    user(6, 'a message of a timer', { scheduledTaskId: 's1' }),
    user(7, '<command-message>pan-status</command-message>\n<command-name>/pan-status</command-name>\n<command-args>now</command-args>'),
    user(14, '<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args></command-args>'),
    line({ type: 'attachment', uuid: 'q8', timestamp: at(8), attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'typed while it worked' } }),
    line({ type: 'attachment', uuid: 'q9', timestamp: at(9), attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'a finished task', origin: { kind: 'task-notification' } } }),
    line({ type: 'system', subtype: 'compact_boundary', uuid: 'c10', timestamp: at(10), compactMetadata: { trigger: 'auto' } }),
    user(11, 'This session is being continued from a previous conversation that ran out of context.', { isCompactSummary: true }),
    line({ type: 'user', timestamp: at(12), message: { role: 'user', content: 'no uuid' } }),
    user(15, '<pasted_content id="1">\nan old\n message</pasted_content id="1">'),
    user(16, '## Conversation Summary Fork\nContext'),
    user(17, '[Deacon] still there?'),
    user(18, IMAGE_NOTE, { isMeta: true }),
    user(19, [{ type: 'text', text: IMAGE_NOTE }], { isMeta: true }),
    user(20, IMAGE_NOTE),
    user(13, `@/home/someone/picture.png\nlook at this ${'x'.repeat(200)}`),
  ].join('');

  it('has the ids, positions and texts of the messages that the parser shows', async () => {
    await writeFile(file, transcript);
    await index();
    const parsed = await parseEntireConversation(file);
    // The outline is in file order; the parser sorts by time.
    const shown = parsed.messages.filter((message) => message.role === 'user').sort((a, b) => a.sequence! - b.sequence!);

    const rows = outline().filter((row) => row.kind !== 'compaction');
    expect(rows.map((row) => [row.messageId, row.position, row.at])).toEqual(shown.map((message) => [message.id, message.sequence, message.createdAt]));
    expect(rows.map((row) => row.preview)).toEqual(shown.map((message) => userMessagePreview(message.text)));
    // PAN-7204: a message has the same kind here as in the live stream.
    const live = withMessageKinds('conv-none', shown).map((message) => (message.kind === 'system' ? 'injected' : message.kind));
    expect(rows.map((row) => row.kind)).toEqual(live);
    expect(outline().filter((row) => row.kind === 'compaction').map((row) => row.messageId)).toEqual(parsed.compactBoundaries?.map((boundary) => boundary.id));
  });

  it('tells typed messages from injected ones and shortens the preview', async () => {
    await writeFile(file, transcript);
    await index();
    const kinds = Object.fromEntries(outline().map((row) => [row.messageId, row.kind]));
    expect(kinds).toMatchObject({ u0: 'typed', u2: 'typed', u5: 'injected', u6: 'injected', u7: 'typed', u14: 'injected', q8: 'typed', q9: 'injected', c10: 'compaction', u13: 'typed', u15: 'agent', u16: 'handoff', u17: 'injected' });

    const last = outline().at(-1)!;
    expect(last.preview.startsWith('look at this xxx')).toBe(true);
    expect(last.preview).toHaveLength(OUTLINE_PREVIEW_CHARS);
    expect(outline(last.position)).toEqual([]);
    expect(outline(outline().at(-2)!.position)).toEqual([last]);
  });

  it('has a row for a typed image note and none for the one Claude Code writes (PAN-7375)', async () => {
    await writeFile(file, transcript);
    await index();
    expect(outline().filter((row) => row.preview.startsWith('[Image: original')).map((row) => [row.messageId, row.kind])).toEqual([['u20', 'typed']]);
  });

  it('has a fact for each message and each finished text, with the ids and positions of the parser (PAN-7670)', async () => {
    await writeFile(file, transcript);
    await index();
    const parsed = await parseEntireConversation(file);
    const shown = [...parsed.messages].sort((a, b) => a.sequence! - b.sequence!);
    expect(facts().map((fact) => [fact.messageId, fact.position, fact.kind])).toEqual(
      shown.map((message) => [message.id, message.sequence, message.role === 'user' ? 'message' : 'answer']));
  });

  it('gives the same rows in small steps, also when a line is longer than a step', async () => {
    await writeFile(file, transcript);
    await index();
    const [whole, wholeFacts] = [outline(), facts()];
    db().exec('DELETE FROM transcript_index');
    expect(await index(100)).toBeGreaterThan(5);
    expect(outline()).toEqual(whole);
    expect(facts()).toEqual(wholeFacts);
  });
});

describe('updateTranscriptIndex', () => {
  it('reads only the added bytes, also after a restart, and an unfinished line when it is complete', async () => {
    await writeFile(file, user(0, 'one') + answer(1));
    await index();
    const indexed = (await stat(file)).size;
    await index();
    expect(starts).toEqual([0]);

    const next = user(2, 'two');
    await appendFile(file, next.slice(0, 30));
    closeOverdeckDatabase();
    await index();
    await appendFile(file, next.slice(30));
    await index();
    expect(starts).toEqual([0, indexed, indexed]);
    expect(outline().map((row) => row.preview)).toEqual(['one', 'two']);
  });

  it.each([
    ['replaced', async () => { await writeFile(`${file}.new`, user(5, 'other') + answer(6) + answer(7)); await rename(`${file}.new`, file); }],
    ['shortened', async () => { await writeFile(file, user(5, 'other')); }],
    ['rewritten in place', async () => { await writeFile(file, user(5, 'other') + answer(6).repeat(20)); }],
    ['indexed by an older version', async () => {
      await writeFile(file, user(5, 'other') + answer(6));
      db().prepare('UPDATE transcript_index SET version = ?').run(INDEX_VERSION - 1);
    }],
  ])('indexes a file again that was %s', async (_how, change) => {
    await writeFile(file, user(0, 'one') + answer(1) + user(2, 'two'));
    const name = async () => (await updateTranscriptIndex(file, { db: db() })).transcript;
    const first = await name();
    await appendFile(file, answer(3));
    // An append keeps the name, so a reader may go on from its last position.
    expect(await name()).toBe(first);
    await change();
    expect(await name()).not.toBe(first);
    expect(outline().map((row) => row.preview)).toEqual(['other']);
    expect(facts().filter((fact) => fact.kind === 'message')).toMatchObject([{ messageId: 'u5', text: 'other' }]);
  });

  it('drops the image note from an outline stored by version 2 (PAN-7375)', async () => {
    await writeFile(file, user(0, 'one') + user(1, IMAGE_NOTE, { isMeta: true }) + answer(2));
    await index();
    db().prepare("INSERT INTO transcript_outline (path, position, message_id, at, kind, preview) VALUES (?, 1, 'u1', ?, 'injected', ?)").run(file, at(1), IMAGE_NOTE);
    db().prepare('UPDATE transcript_index SET version = 2').run();
    expect(outline()).toHaveLength(2);

    await index();

    expect(outline().map((row) => row.messageId)).toEqual(['u0']);
  });

  it('reads what a question points at in a transcript that was indexed with version 4 (PAN-7734)', async () => {
    await writeFile(file, user(0, 'one') + answer(1));
    await index();
    const stored = facts();
    db().prepare("UPDATE transcript_facts SET facts = '{\"answer\":{\"words\":[\"phone\"]}}' WHERE kind = 'answer'").run();
    db().prepare('UPDATE transcript_index SET version = 4').run();
    expect(facts()).not.toEqual(stored);

    await index();

    expect(facts()).toEqual(stored);
  });

  it('goes on with an index that was stored before its rows had a name of their own', async () => {
    await writeFile(file, user(0, 'one') + answer(1));
    await index();
    db().exec('ALTER TABLE transcript_index DROP COLUMN epoch');
    closeOverdeckDatabase();

    await appendFile(file, user(2, 'two'));
    const { transcript } = await updateTranscriptIndex(file, { db: db() });
    expect(transcript).toMatch(/:0$/);
    expect(starts).toHaveLength(2);
    expect(starts[1]).toBeGreaterThan(0);
    expect(outline().map((row) => row.preview)).toEqual(['one', 'two']);
  });

  it('treats a missing transcript as empty', async () => {
    expect(await updateTranscriptIndex(file, { db: db() })).toEqual({ transcript: null, complete: true });
    expect(outline()).toEqual([]);
  });

  it('writes nothing for a session whose post was deleted', async () => {
    await writeFile(file, user(0, 'one') + answer(1));
    db().prepare("INSERT INTO conversations (id, name, cwd, created_at, content_deleted_at) VALUES ('c1', 'mbot-1', '/work', 1, 2)").run();
    db().prepare("INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES ('c1', 'claude-code', 'session', 1)").run();
    expect(await updateTranscriptIndex(file, { db: db() })).toEqual({ transcript: null, complete: true });
    expect([outline(), facts(), db().prepare('SELECT COUNT(*) AS n FROM transcript_index').get()]).toEqual([[], [], { n: 0 }]);
  });
});
