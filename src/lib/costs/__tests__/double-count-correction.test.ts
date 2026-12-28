/**
 * PAN-7841: replies that were counted once for each transcript line are taken out of both stores, with a way back.
 * DbLive resolves the database path at module load, so each test sets HOME and OVERDECK_HOME before a dynamic import.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TranscriptReplies } from '../double-count-proof.js';
import { replyKey } from '../reply-key.js';

const T0 = Date.parse('2026-12-01T12:00:00Z');
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const original = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };

let home: string;
let archivePath: string;
let copyPath: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7841-'));
  archivePath = join(home, '.overdeck/costs/events.jsonl');
  copyPath = join(home, '.overdeck/costs/double-counted.jsonl');
  mkdirSync(dirname(archivePath), { recursive: true });
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  vi.resetModules();
});

afterEach(async () => {
  (await import('../../overdeck/infra.js')).closeOverdeckDatabase();
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

const transcriptPath = (file: string) => join(home, '.claude/projects/-home-u-proj', file);
const transcriptLine = (message: string, input: number) => `${JSON.stringify({
  type: 'assistant', message: { id: message, model: 'gpt-5.6-sol', usage: { input_tokens: input, output_tokens: 20 } },
})}\n`;
/** `messages[i]` is the message of transcript line i of session `n`; all lines have the same counts. */
function transcript(n: number, messages: string[], { input = n, file = `${id(n)}.jsonl` } = {}): void {
  mkdirSync(dirname(transcriptPath(file)), { recursive: true });
  writeFileSync(transcriptPath(file), messages.map((message) => transcriptLine(message, input)).join(''));
}
const event = (n: number, i: number, over: Record<string, unknown> = {}) => ({
  ts: new Date(T0 + n * 60_000 + i * 10).toISOString(), type: 'cost', agentId: 'agént', issueId: 'PAN-7001', sessionType: 'work',
  provider: 'openai', model: 'gpt-5.6-sol', input: n, output: 20, cacheRead: 0, cacheWrite: 0, cost: 1, sessionId: id(n), ...over,
});

async function load() {
  const { correctDoubleCounts, doubleCountCorrected, restoreDoubleCounts } = await import('../double-count-correction.js');
  const { getOverdeckDatabase } = await import('../../overdeck/infra.js');
  const { setSetting } = await import('../../overdeck/control-settings.js');
  const { ensureCostIssueDayRollup } = await import('../../overdeck/cost-issue-day-rollup.js');
  const db = getOverdeckDatabase();
  expect(ensureCostIssueDayRollup(db)).toBe(true);
  const insert = (e: ReturnType<typeof event>) => db.prepare(`INSERT INTO cost_events
    (ts, issue_id, agent_id, session_id, session_type, provider, model, input, output, cache_read, cache_write, cost, source_file)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(Date.parse(e.ts), e.issueId, e.agentId, e.sessionId, e.sessionType, e.provider, e.model, e.input, e.output, e.cacheRead, e.cacheWrite, e.cost, (e as { source?: string }).source ?? null);
  /** Entries of session `n` as the old recorder wrote them, in both stores. */
  const recorded = (n: number, count: number, over: Record<string, unknown> = {}) => {
    for (let i = 0; i < count; i++) {
      const e = event(n, i, over);
      writeFileSync(archivePath, `${JSON.stringify(e)}\n`, { flag: 'a' });
      insert(e);
    }
  };
  const archive = () => readFileSync(archivePath, 'utf8');
  const rows = () => db.prepare('SELECT * FROM cost_events ORDER BY id').all() as Array<Record<string, string | number | null>>;
  /** USD, which is 1 for each entry, in each place that counts. */
  const counted = () => ({
    archive: archive().split('\n').filter((line) => line.trim() !== '').length,
    rows: rows().length,
    ...Object.fromEntries([['cost_agent_rollup', 'billable_cost'], ['cost_session_rollup', 'cost'], ['cost_issue_rollup', 'cost'], ['cost_issue_day_rollup', 'cost']]
      .map(([table, column]) => [table, (db.prepare(`SELECT COALESCE(SUM(${column}), 0) AS usd FROM ${table}`).get() as { usd: number }).usd])),
  });
  const run = (over: Partial<Parameters<typeof correctDoubleCounts>[0]> = {}) => correctDoubleCounts({ maxMs: 60_000, now: () => 0, ...over });
  return { db, run, recorded, insert, archive, rows, counted, setSetting, corrected: doubleCountCorrected, restore: restoreDoubleCounts };
}
const everywhere = (n: number) => ({ archive: n, rows: n, cost_agent_rollup: n, cost_session_rollup: n, cost_issue_rollup: n, cost_issue_day_rollup: n });
const copies = () => readFileSync(copyPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
/** A clock that ticks when it is asked: the first time is after the archive was read. */
const clock = (visit: (call: number) => void) => { let call = 0; return () => { visit(call); return call++; }; };

describe('taking out what was counted twice', () => {
  it('counts each proven reply once in both stores and all sums, and copies the rest first', async () => {
    const { run, recorded, archive, rows, counted, corrected } = await load();
    transcript(1, ['a', 'a', 'a']);
    transcript(2, ['b']);
    transcript(2, ['c', 'c'], { file: `${id(2)}/subagents/agent-x.jsonl`, input: 9 });
    recorded(1, 3);
    recorded(2, 2, { input: 9 });
    const [before, rowsBefore] = [archive(), rows()];
    expect(await run()).toMatchObject({ done: true, sessions: 2, entries: 3, removedUsd: 3, remaining: 0, errors: [] });
    expect(counted()).toEqual(everywhere(2));
    expect(rows().map((row) => row.id)).toEqual([1, 4]);
    expect(Buffer.byteLength(archive())).toBe(Buffer.byteLength(before)); // the offsets of every reader stay
    const text = before.split('\n');
    // No blank line is left: the spaces are the end of the line before, which is the same JSON.
    expect(archive().split('\n').map((line) => line.trimEnd())).toEqual([text[0], text[3], '']);
    expect(archive().split('\n').slice(0, -1).every((line) => line !== '' && JSON.parse(line).cost === 1)).toBe(true);
    expect(copies().map((copy) => copy.finished ?? copy.lines.map((line: { text: string }) => line.text.trim())))
      .toEqual([[text[1], text[2]], id(1), [text[4]], id(2)]);
    expect(copies()[0].rows).toEqual([rowsBefore[1], rowsBefore[2]]);
    expect(statSync(copyPath).mode & 0o777).toBe(0o600);
    expect(corrected()).toEqual({ usd: 3, from: event(1, 1).ts, to: event(2, 1).ts });
  });

  it('leaves everything that nothing proves byte for byte as it is', async () => {
    const { run, recorded, archive, rows, corrected } = await load();
    transcript(1, ['a', 'b']); // two replies with the same counts
    transcript(2, ['a']); // fewer lines than entries
    transcript(4, ['a', 'a']);
    transcript(5, ['a', 'a']);
    recorded(1, 2);
    recorded(2, 2);
    recorded(3, 2); // no transcript
    recorded(4, 1);
    recorded(5, 2, { requestId: 'req_1' });
    const before = [archive(), rows()];
    // The rows of 5 have no request id here, so only its archive lines stay for that reason.
    expect(await run()).toMatchObject({ done: true, sessions: 0, errors: [] });
    expect([archive(), rows()]).toEqual(before);
    expect(existsSync(copyPath)).toBe(false);
    expect(corrected()).toBeNull();
  });

  it('comes to the same end after a stop at any place', async () => {
    const { db, run, recorded, insert, archive, rows, counted, setSetting, corrected } = await load();
    transcript(1, ['a', 'a', 'a']);
    recorded(1, 3);
    const before = archive();
    await run();
    const [after, [batch, finished]] = [archive(), readFileSync(copyPath, 'utf8').trim().split('\n') as [string, string]];
    const end = [after, rows(), corrected()];
    /** The state in which a stop leaves the machine. */
    const stop = (state: { copy: string; rows: 'there' | 'gone'; archive: string }) => {
      setSetting('double_count_correction', JSON.stringify({ done: false, restored: false, after: '', sessions: 0, entries: 0, usd: 0, from: null, to: null }));
      writeFileSync(copyPath, state.copy);
      writeFileSync(archivePath, state.archive);
      if (state.rows === 'gone') return;
      db.exec("DELETE FROM cost_events; DELETE FROM sqlite_sequence WHERE name = 'cost_events'");
      for (const i of [0, 1, 2]) insert(event(1, i));
    };
    const cut = Buffer.byteLength(before.split('\n').slice(0, 2).join('\n')); // the first of the two lines is overwritten
    const half = Buffer.concat([Buffer.from(after).subarray(0, cut), Buffer.from(before).subarray(cut)]).toString('utf8');
    const stops: Array<Parameters<typeof stop>[0]> = [
      { copy: batch.slice(0, 50), rows: 'there', archive: before }, // while the copy was written
      { copy: `${batch}\n`, rows: 'there', archive: before },
      { copy: `${batch}\n`, rows: 'gone', archive: before },
      { copy: `${batch}\n`, rows: 'gone', archive: half },
      { copy: `${batch}\n`, rows: 'gone', archive: after },
      { copy: `${batch}\n${finished}\n`, rows: 'gone', archive: after }, // before the sums were kept
    ];
    for (const [i, state] of stops.entries()) {
      stop(state);
      expect(await run(), `stop ${i}`).toMatchObject({ done: true, errors: [] });
      expect([archive(), rows(), corrected()], `stop ${i}`).toEqual(end);
      expect(counted(), `stop ${i}`).toEqual(everywhere(1));
    }
  });

  it('loses no line that a recorder appends meanwhile', async () => {
    const { run, recorded, archive } = await load();
    for (let n = 1; n <= 40; n++) { transcript(n, ['a', 'a']); recorded(n, 2); }
    const recorder = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      let i = 0;
      const add = () => { for (let n = 0; n < 20; n++) fs.appendFileSync(${JSON.stringify(archivePath)}, JSON.stringify({ new: i++ }) + '\\n'); if (i < 2000) setImmediate(add); };
      add();
    `]);
    const ended = new Promise((done) => recorder.once('exit', done));
    expect(await run()).toMatchObject({ done: true, sessions: 40, entries: 40, errors: [] });
    expect(await ended).toBe(0);
    const lines = archive().split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
    expect(lines.filter((line) => 'new' in line).map((line) => line.new)).toEqual(Array.from({ length: 2000 }, (_, i) => i));
    expect(lines).toHaveLength(2040);
  });

  it('changes nothing in an archive that was replaced after it was read, and goes on in the next run', async () => {
    const { run, recorded, archive, rows, counted } = await load();
    transcript(1, ['a', 'a']);
    recorded(1, 2);
    const newer = `${JSON.stringify(event(7, 0, { agentId: 'another one' }))}\n${archive()}`;
    const before = rows();
    const now = clock((call) => { if (call === 0) { writeFileSync(`${archivePath}.tmp`, newer); renameSync(`${archivePath}.tmp`, archivePath); } });
    expect(await run({ now })).toMatchObject({ done: false, remaining: 1, sessions: 0, errors: [{ path: archivePath }] });
    expect([archive(), rows()]).toEqual([newer, before]);
    expect(await run()).toMatchObject({ done: true, sessions: 1, errors: [] });
    expect(counted()).toEqual({ ...everywhere(1), archive: 2 });
  });

  it('changes neither store when the archive was replaced between a stop and the next run', async () => {
    const { db, run, recorded, insert, archive, rows, counted, setSetting } = await load();
    transcript(1, ['a', 'a']);
    recorded(1, 2);
    const [before, rowsBefore] = [archive(), rows()];
    await run();
    setSetting('double_count_correction', JSON.stringify({ done: false, restored: false, after: '', sessions: 0, entries: 0, usd: 0, from: null, to: null }));
    writeFileSync(copyPath, `${readFileSync(copyPath, 'utf8').split('\n')[0]}\n`); // stopped after the copy
    db.exec("DELETE FROM cost_events; DELETE FROM sqlite_sequence WHERE name = 'cost_events'");
    for (const i of [0, 1]) insert(event(1, i));
    const newer = `${JSON.stringify(event(7, 0, { agentId: 'another one' }))}\n${before}`;
    writeFileSync(archivePath, newer);
    expect(await run()).toMatchObject({ done: false, remaining: 1, sessions: 0, errors: [{ path: archivePath }] });
    expect([archive(), rows()]).toEqual([newer, rowsBefore]);
    expect(await run()).toMatchObject({ done: true, sessions: 1, errors: [] });
    expect(counted()).toEqual({ ...everywhere(1), archive: 2 });
  });

  describe('an entry that `pan cost backfill` stored once more', () => {
    const SOURCE = 'reconciler:/somewhere/session.jsonl';
    /** The transcript at rest: two replies, the first with two lines. */
    const atRest = (n: number, change: (path: string) => void = () => undefined) => {
      transcript(n, ['a', 'a']);
      const path = transcriptPath(`${id(n)}.jsonl`);
      writeFileSync(path, transcriptLine('b', 90), { flag: 'a' });
      change(path);
      if (n !== 6) utimesSync(path, T0 / 1000, T0 / 1000);
    };
    const minuteEarlier = (n: number) => ({ source: SOURCE, ts: new Date(T0 + n * 60_000 - 50_000).toISOString() });

    it('goes out when the whole transcript has only one such reply, and that of the recorder stays', async () => {
      const { run, recorded, archive, rows, counted, restore } = await load();
      for (const n of [1, 2]) atRest(n);
      recorded(1, 1, minuteEarlier(1)); // the reply once in each store, with one entry of the recorder
      recorded(1, 1);
      recorded(2, 1, minuteEarlier(2)); // and with two
      recorded(2, 2);
      recorded(2, 1, { input: 90 });
      const before = [archive(), rows()];
      expect(await run()).toMatchObject({ done: true, sessions: 2, entries: 3, errors: [] });
      expect(counted()).toEqual(everywhere(3));
      expect(rows().map((row) => [row.id, row.source_file])).toEqual([[2, null], [4, null], [6, null]]);
      expect(archive()).not.toContain(SOURCE);
      expect(await restore({ write: true })).toMatchObject({ rows: 3, lines: 3, missingRows: 0 });
      expect([archive(), rows()]).toEqual(before);
    });

    it('lets the backfill read the transcript again, which adds the rest', async () => {
      const { run, recorded, rows, db } = await load();
      const { recordFileReconcileState } = await import('../skip-cache.js');
      const { reconcile } = await import('../reconciler.js');
      atRest(1);
      const path = transcriptPath(`${id(1)}.jsonl`);
      recorded(1, 1);
      recorded(1, 1, { ...minuteEarlier(1), source: `reconciler:${path}` });
      const { mtimeMs, size, ino } = statSync(path);
      for (const other of [path, '/another.jsonl']) recordFileReconcileState({ path: other, mtimeMs, size, verdict: 'imported', inode: ino, byteOffset: size });
      expect(await run()).toMatchObject({ sessions: 1, entries: 1, errors: [] });
      expect(db.prepare('SELECT path FROM cost_reconcile_file_state').all()).toEqual([{ path: '/another.jsonl' }]);
      expect(await reconcile({ includePi: false })).toMatchObject({ eventsImported: 1, errors: [] });
      expect(rows().map((row) => row.input)).toEqual([1, 90]);
    });

    it('stays when the transcript is not whole, has two such replies, or the recorder has none', async () => {
      const { run, recorded, archive, rows } = await load();
      atRest(1, (path) => writeFileSync(path, readFileSync(path, 'utf8').trimEnd())); // cut in the last line
      atRest(2, (path) => writeFileSync(path, '{"type":"assis\n', { flag: 'a' })); // a line that cannot be read
      atRest(3, (path) => writeFileSync(path, transcriptLine('c', 3), { flag: 'a' })); // two replies with these counts
      atRest(4); // an entry that is not in the transcript, so there was more
      atRest(5); // only the entry of the backfill
      atRest(6); // written just now
      for (const n of [1, 2, 3, 4, 6]) recorded(n, 1);
      for (const n of [1, 2, 3, 4, 5, 6]) recorded(n, 1, minuteEarlier(n));
      recorded(4, 1, { input: 77 });
      const before = [archive(), rows()];
      expect(await run()).toMatchObject({ done: true, sessions: 0, errors: [] });
      expect([archive(), rows()]).toEqual(before);
    });
  });

  it('ends after its time, goes on after the last session, and passes one that it cannot read', async () => {
    const { run, recorded, counted } = await load();
    transcript(1, ['a', 'b']); // proves nothing, and is not read again
    for (const n of [2, 4]) transcript(n, ['a', 'a']);
    symlinkSync('/nowhere', transcriptPath(`${id(3)}.jsonl`));
    for (const n of [1, 2, 3, 4]) recorded(n, 2);
    const turns = [];
    for (let i = 0; i < 4; i++) turns.push(await run({ maxMs: 1, now: clock(() => {}) }));
    expect(turns.map(({ remaining, sessions, errors, done }) => [remaining, sessions, errors.length, done]))
      .toEqual([[3, 0, 0, false], [2, 1, 0, false], [1, 0, 1, false], [0, 1, 0, true]]);
    expect(counted()).toEqual(everywhere(6));
    rmSync(join(home, '.claude'), { recursive: true });
    expect(await run()).toMatchObject({ done: true, sessions: 0 });
  });

  it('leaves nothing for the other steps that read the same transcript afterwards', async () => {
    const { run, recorded, archive, rows } = await load();
    const { correctClaudeCosts } = await import('../claude-cost-correction.js');
    const { makeUpClaudeCosts } = await import('../claude-cost-makeup.js');
    transcript(1, ['a', 'a', 'a']);
    utimesSync(transcriptPath(`${id(1)}.jsonl`), T0 / 1000, T0 / 1000);
    recorded(1, 3);
    await run();
    const end = [archive(), rows()];
    expect(await correctClaudeCosts({ maxMs: 60_000 })).toMatchObject({ filesRead: 1, errors: [] });
    expect(await makeUpClaudeCosts({ maxMs: 60_000 })).toMatchObject({ done: true, errors: [] });
    expect([archive(), rows()]).toEqual(end);
  });

  it('deletes the rows in small steps, with a pause for other writers', async () => {
    const { run, recorded, counted } = await load();
    const { createCostWritePacer } = await import('../../overdeck/cost-batch.js');
    transcript(1, Array.from({ length: 8 }, () => 'a'));
    recorded(1, 8);
    const rowsAtPause: number[] = [];
    const pacer = createCostWritePacer({ maxRowsPerTx: 3, maxLockHoldMs: 1, now: clock(() => {}), sleep: async () => { rowsAtPause.push(counted().rows); } });
    expect(await run({ pacer })).toMatchObject({ done: true, entries: 7 });
    expect(rowsAtPause.length).toBeGreaterThan(1);
    expect(rowsAtPause.every((left, i) => (rowsAtPause[i - 1] ?? 8) - left <= 3)).toBe(true);
    expect(counted()).toEqual(everywhere(1));
  });

  it.each([['the last session', 1], ['a session with another one after it', 2]])('goes on in the next run when an error ends %s halfway', async (_name, sessions) => {
    const { db, run, recorded, counted, corrected } = await load();
    const { createCostWritePacer } = await import('../../overdeck/cost-batch.js');
    for (let n = 1; n <= sessions; n++) { transcript(n, ['a', 'a', 'a', 'a', 'a', 'a']); recorded(n, 6); }
    const locked = () => db.exec("CREATE TEMP TRIGGER IF NOT EXISTS locked BEFORE DELETE ON cost_events BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    const pacer = createCostWritePacer({ maxRowsPerTx: 1, maxLockHoldMs: 1, now: clock(() => {}), sleep: async () => locked() });
    expect(await run({ pacer })).toMatchObject({ done: false, sessions: 0, remaining: sessions, errors: [{ path: id(1), error: expect.stringContaining('database is locked') }] });
    expect(counted()).toMatchObject({ archive: 6 * sessions, rows: 6 * sessions - 1 }); // the first transaction went through
    expect(await run()).toMatchObject({ done: false, sessions: 0, remaining: 1, errors: [{ path: id(1) }] }); // still locked
    db.exec('DROP TRIGGER locked');
    expect(await run()).toMatchObject({ done: true, sessions, remaining: 0, errors: [] });
    expect(counted()).toEqual(everywhere(sessions));
    expect(corrected()?.usd).toBe(5 * sessions);
  });

  it('takes a proof in place of transcripts, after the normal run', async () => {
    const { db, run, recorded, counted, corrected } = await load();
    for (const n of [1, 2]) recorded(n, 2);
    const proof = new Map<string, TranscriptReplies>([[id(2), new Map([[replyKey('gpt-5.6-sol', [2, 20, 0, 0]), { messages: 1, lines: 2 }]])]]);
    await expect(run({ proof })).rejects.toThrow('has not ended yet');
    expect(await run()).toMatchObject({ done: true, sessions: 0 });
    db.exec("CREATE TEMP TRIGGER locked BEFORE DELETE ON cost_events BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    expect(await run({ proof })).toMatchObject({ done: false, sessions: 0, remaining: 1 });
    db.exec('DROP TRIGGER locked');
    expect(await run({ proof })).toMatchObject({ done: true, sessions: 1, entries: 1 });
    expect(await run({ proof })).toMatchObject({ sessions: 0 });
    expect(counted()).toEqual(everywhere(3));
    expect(corrected()?.usd).toBe(1);
  });
});

describe('putting it back', () => {
  it('makes both stores and the sums what they were, and nothing is taken out again', async () => {
    const { run, recorded, archive, rows, counted, corrected, restore } = await load();
    for (const n of [1, 2]) { transcript(n, ['a', 'a', 'a']); recorded(n, 3); }
    const before = [archive(), rows(), counted()];
    await run();
    const after = [archive(), rows(), counted()];
    expect(await restore({ write: false })).toEqual({ sessions: 2, lines: 4, rows: 4, usd: 4, missingRows: 0, keptAs: null });
    expect([archive(), rows(), counted()]).toEqual(after);
    expect(corrected()).not.toBeNull();

    const restored = await restore({ write: true, now: () => T0 });
    expect(restored).toMatchObject({ sessions: 2, lines: 4, rows: 4, usd: 4, missingRows: 0 });
    expect([archive(), rows(), counted()]).toEqual(before);
    expect(corrected()).toBeNull();
    expect(readdirSync(dirname(archivePath)).filter((name) => name.startsWith('double-counted'))).toEqual(['double-counted-restored-2026-12-01T12-00-00.000Z.jsonl']);
    expect(restored.keptAs).toContain('double-counted-restored-2026-12-01T12-00-00.000Z.jsonl');

    expect(await run()).toMatchObject({ sessions: 0 });
    expect(await restore({ write: true })).toMatchObject({ sessions: 0, lines: 0, rows: 0, keptAs: null });
    expect([archive(), rows(), counted()]).toEqual(before);
  });

  it('appends the lines when the archive was replaced, and says which rows are missing', async () => {
    const { db, run, recorded, archive, counted, restore } = await load();
    transcript(1, ['a', 'a', 'a']);
    recorded(1, 3);
    const lines = archive().trim().split('\n');
    await run();
    const other = JSON.stringify(event(7, 0, { agentId: 'another one' }));
    writeFileSync(archivePath, `${other}\n${lines[0]}\n${other}\n${other}\n`); // offsets of the copy are inside of other lines
    db.prepare("INSERT INTO cost_events (id, ts, session_id, cost) VALUES (2, 1, 'other', 0)").run();
    expect(await restore({ write: true })).toMatchObject({ lines: 2, rows: 2, missingRows: 1 });
    expect(archive().trim().split('\n')).toEqual([other, lines[0], other, other, lines[1], lines[2]]);
    expect(counted().archive).toBe(6);
  });

  it('waits for a correction that is still running', async () => {
    const { run, recorded, restore } = await load();
    for (const n of [1, 2]) { transcript(n, ['a', 'a']); recorded(n, 2); }
    expect(await run({ maxMs: 1, now: clock(() => {}) })).toMatchObject({ remaining: 1 });
    await expect(restore({ write: true })).rejects.toThrow('still running');
    expect(await restore({ write: false }).catch(() => 'refused')).toBe('refused');
  });
});
