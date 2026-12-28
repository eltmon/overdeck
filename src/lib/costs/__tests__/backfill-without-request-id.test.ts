/**
 * PAN-7848: `pan cost backfill --write` for models that send no request id. A reply has several transcript lines there.
 * DbLive resolves the database path at module load, so each test sets HOME and OVERDECK_HOME before a dynamic import.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SESSION = '00000000-0000-4000-8000-000000000001';
const T0 = Date.parse('2026-12-21T12:00:00Z');
const original = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };
let home: string;
let transcript: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7848-'));
  mkdirSync(join(home, '.overdeck/costs'), { recursive: true });
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  vi.resetModules();
  // Three replies: "a" has two lines, "b" three, "c" one.
  transcript = join(home, `.claude/projects/-home-u-proj/${SESSION}.jsonl`);
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, ['a', 'a', 'b', 'b', 'b', 'c'].map((message, i) => line(message, i)).join(''));
  touch(1);
});
const INPUT: Record<string, number> = { a: 100, b: 200, c: 300, d: 400 };
const line = (message: string, i: number, output = 20) => `${JSON.stringify({
  type: 'assistant', timestamp: new Date(T0 + i * 1000).toISOString(),
  message: { id: `msg_${message}`, model: 'gpt-5.6-sol', usage: { input_tokens: INPUT[message], output_tokens: output } },
})}\n`;
/** An older time than an hour ago, and another one, so that the transcript is read again. */
const touch = (n: number) => utimesSync(transcript, T0 / 1000 + n, T0 / 1000 + n);

afterEach(async () => {
  (await import('../../overdeck/infra.js')).closeOverdeckDatabase();
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

async function load() {
  const { reconcile } = await import('../reconciler.js');
  const { getOverdeckDatabase } = await import('../../overdeck/infra.js');
  const db = getOverdeckDatabase();
  const archivePath = join(home, '.overdeck/costs/events.jsonl');
  /** The replies that are stored, by their input tokens. */
  const stored = () => ({
    rows: (db.prepare('SELECT input FROM cost_events ORDER BY input').all() as Array<{ input: number }>).map((row) => row.input),
    archive: existsSync(archivePath) ? readFileSync(archivePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line).input as number).sort((x, y) => x - y) : [],
  });
  const withoutId = (message: string, sourceFile: string | null, session = SESSION) => db.prepare(`INSERT INTO cost_events
    (ts, session_id, session_type, provider, model, input, output, cache_read, cache_write, cost, source_file)
    VALUES (?, ?, 'work', 'openai', 'gpt-5.6-sol', ?, 20, 0, 0, 1, ?)`).run(T0 + 20_000, session, INPUT[message], sourceFile);
  const backfill = (dryRun = false) => reconcile({ includePi: false, dryRun });
  /** What `pan cost backfill --write` of 0.102.2 did with this transcript: no message id, and the file counts as read. */
  const oldBackfill = async () => {
    const { reconcileClaudeTranscriptFile } = await import('../claude-transcript-file.js');
    const { recordCostEventsThroughOverdeck } = await import('../reconciler.js');
    await reconcileClaudeTranscriptFile(transcript, () => ({ agentId: 'unattributed', issueId: 'PAN-1', sessionType: 'implementation', sessionId: SESSION }),
      { record: (events) => recordCostEventsThroughOverdeck(events, `reconciler:${transcript}`) });
  };
  return { oldBackfill, db, backfill, stored, withoutId };
}
const once = { rows: [100, 200, 300], archive: [100, 200, 300] };

describe('the cost backfill for models without a request id', () => {
  it('stores every reply of a session without entries once, and nothing when it runs again', async () => {
    const { backfill, stored } = await load();
    expect(await backfill(true)).toMatchObject({ eventsImported: 3 });
    expect(stored()).toEqual({ rows: [], archive: [] });
    expect(await backfill()).toMatchObject({ eventsImported: 3, errors: [] });
    expect(stored()).toEqual(once);
    expect(await backfill()).toMatchObject({ eventsImported: 0, cacheSkipped: 1 }); // not read again
    touch(2);
    expect(await backfill(true)).toMatchObject({ eventsImported: 0 });
    expect(await backfill()).toMatchObject({ eventsImported: 0, errors: [] });
    expect(stored()).toEqual(once);
  });

  it('counts no reply again that the old recorder stored without an id', async () => {
    const { backfill, stored, withoutId } = await load();
    for (const message of ['a', 'a', 'b', 'b', 'b', 'c']) withoutId(message, null);
    const before = stored();
    expect(await backfill(true)).toMatchObject({ eventsImported: 0, duplicatesSkipped: 6 });
    expect(await backfill()).toMatchObject({ eventsImported: 0, duplicatesSkipped: 6, errors: [] });
    expect(stored()).toEqual(before);
  });

  it('adds a reply although another session has one with the same counts', async () => {
    const { db, backfill, withoutId } = await load();
    for (const message of ['a', 'b', 'c']) withoutId(message, null, 'another-session');
    expect(await backfill()).toMatchObject({ eventsImported: 3, errors: [] });
    expect(db.prepare('SELECT COUNT(*) AS n FROM cost_events WHERE session_id = ?').get(SESSION)).toEqual({ n: 3 });
  });

  it('adds only the rest when the backfill of 0.102.2 stored the first reply and counts the transcript as read', async () => {
    const { backfill, stored, oldBackfill } = await load();
    await oldBackfill();
    expect(stored()).toEqual({ rows: [100], archive: [100] });
    expect(await backfill(true)).toMatchObject({ eventsImported: 2, cacheSkipped: 0 });
    expect(await backfill()).toMatchObject({ eventsImported: 2, errors: [] });
    expect(stored()).toEqual(once);
    expect(await backfill()).toMatchObject({ eventsImported: 0, cacheSkipped: 1 }); // now it is read
    touch(2);
    expect(await backfill()).toMatchObject({ eventsImported: 0 });
    expect(stored()).toEqual(once);
  });

  it('adds the replies before the new ones too when that transcript has grown', async () => {
    const { backfill, stored, oldBackfill } = await load();
    await oldBackfill();
    writeFileSync(transcript, line('d', 6), { flag: 'a' });
    expect(await backfill()).toMatchObject({ eventsImported: 3, errors: [] });
    expect(stored()).toEqual({ rows: [...once.rows, 400], archive: [...once.archive, 400] });
  });

  it('leaves out every line of a reply that is stored, also in the transcript of a fork that is read after it', async () => {
    const { db, backfill, withoutId } = await load();
    withoutId('a', null);
    writeFileSync(transcript, line('a', 0) + line('a', 1, 21)); // the last line has one output token more
    const fork = transcript.replace('000001.jsonl', '000002.jsonl');
    writeFileSync(fork, line('a', 0) + line('b', 2));
    expect(await backfill()).toMatchObject({ eventsImported: 1, errors: [] });
    expect(db.prepare('SELECT session_id, input FROM cost_events ORDER BY id').all()).toEqual([
      { session_id: SESSION, input: 100 }, { session_id: SESSION.replace('000001', '000002'), input: 200 },
    ]);
  });
});

describe('the step that adds missing costs by itself (PAN-7830)', () => {
  it('stores every reply once too, and the backfill adds nothing after it', async () => {
    const { db, backfill, stored } = await load();
    const { makeUpClaudeCosts } = await import('../claude-cost-makeup.js');
    db.prepare("INSERT INTO conversations (id, name, cwd, status, created_at) VALUES ('c1', 'conv-1', '/tmp', 'active', 1)").run();
    db.prepare("INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES ('c1', 'claude-code', ?, ?)").run(SESSION, T0);
    expect(await makeUpClaudeCosts({ maxMs: 60_000, now: () => Date.parse('2026-12-28T12:00:00Z') })).toMatchObject({ done: true, sessions: 1, requests: 3, errors: [] });
    expect(stored()).toEqual(once);
    touch(2);
    expect(await backfill()).toMatchObject({ eventsImported: 0, errors: [] });
    expect(stored()).toEqual(once);
  });
});
