/**
 * Take out the cost entries that a transcript proves to be too many (PAN-7841), with a copy and a way back.
 *
 * For each session, in this order:
 * 1. what is too many goes into `double-counted.jsonl` beside the archive: the archive lines with their offset and the
 *    rows of cost_events, as one line that is on the disk before anything changes;
 * 2. the rows are deleted, a few in each transaction; the triggers of the four sums follow, and the one for the days adds
 *    up a whole day again for each row, so that all rows of a session at once would hold the lock for seconds;
 * 3. the archive lines are overwritten in place with spaces, only where exactly the copied text stands. The line break before
 *    them goes too: the spaces are then the end of the line before, which is still the same JSON, and no blank line is left
 *    that a reader or a script of the user would have to know about;
 * 4. a line says that this session is finished.
 * After a stop or an error the next run does an unfinished session again from its copy; a step that was done changes nothing
 * then. So a run ends at the first error after step 1 began: the unfinished session has to stay the last one in the copy.
 * When the archive was replaced before step 2, nothing is changed, step 4 says so, and the next run reads it again.
 *
 * The archive is not replaced by a new file: recorders append to it without a lock, and a line that came between the copy
 * and the rename would be lost. In place all offsets stay valid. The readers that keep sums read again when `double-counted.jsonl` has changed, so its last line comes after the last change.
 *
 * Runs in the database worker.
 */
import { appendFileSync, closeSync, existsSync, fstatSync, fsyncSync, openSync, readdirSync, readSync, renameSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { getSetting, setSetting } from '../overdeck/control-settings.js';
import { createCostWritePacer, type CostWritePacer } from '../overdeck/cost-batch.js';
import { costArchivePath, getOverdeckDatabase } from '../overdeck/infra.js';
import { claudeProjectsRoot, listClaudeSessionSubagentTranscripts } from '../runtimes/storage/claude-code.js';
import { proofOfSession, surplusOfSession, type SessionProof, type StoredEntry, type TranscriptReplies } from './double-count-proof.js';
import { doubleCountedPath } from './double-counted-file.js';
import { replyKey } from './reply-key.js';
import { streamCompleteLines } from './transcript-line-stream.js';

const STATE_KEY = 'double_count_correction';

/** What was taken out; the copy is the source, and each run begins by adding it up. */
interface Totals {
  sessions: number;
  entries: number;
  usd: number;
  /** The first and the last time, or null when nothing was taken out. */
  from: string | null;
  to: string | null;
}
interface CorrectionState extends Totals {
  /** Every session with a transcript was looked at once. */
  done: boolean;
  /** Put back by a person: nothing is taken out again. */
  restored: boolean;
  /** The last session that was looked at; they go in the order of their ids. */
  after: string;
}

export interface DoubleCountResult {
  /** False when the run ended before its last session: call it again. */
  done: boolean;
  /** Sessions left because `maxMs` was over or an error ended the run. */
  remaining: number;
  sessions: number;
  entries: number;
  removedUsd: number;
  errors: Array<{ path: string; error: string }>;
}

/** `text` begins with the line break before the line, except at the start of the archive. */
interface ArchiveLine { offset: number; text: string }
type Row = Record<string, string | number | null>;
/** Step 1: everything that is taken out of one session. */
interface Batch { session: string; lines: ArchiveLine[]; rows: Row[]; usd: number; from: string; to: string }
/** Step 4. `lines` is false when the archive was replaced, so that its lines are still there. */
interface Finished { finished: string; lines: boolean }
interface Copy { batch: Batch; finished: Finished | null }

const copyPath = () => doubleCountedPath(costArchivePath());

const noTotals = (): Totals => ({ sessions: 0, entries: 0, usd: 0, from: null, to: null });

function addTo(totals: Totals, batch: Batch): void {
  totals.sessions += 1;
  totals.entries += batch.lines.length;
  totals.usd += batch.usd;
  if (totals.from === null || batch.from < totals.from) totals.from = batch.from;
  if (totals.to === null || batch.to > totals.to) totals.to = batch.to;
}

function readState(): CorrectionState {
  const text = getSetting(STATE_KEY);
  return text === null
    ? { done: false, restored: false, after: '', ...noTotals() }
    : JSON.parse(text) as CorrectionState;
}

const saveState = (state: CorrectionState) => setSetting(STATE_KEY, JSON.stringify(state));

/** What the cost view says; null when nothing was taken out, or when it is back. */
export function doubleCountCorrected(): { usd: number; from: string; to: string } | null {
  const { usd, from, to, restored } = readState();
  return restored || from === null || to === null ? null : { usd, from, to };
}

function readAt(file: number, offset: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  return bytes.subarray(0, readSync(file, bytes, 0, length, offset));
}

function appendCopy(entry: Batch | Finished): void {
  const file = openSync(copyPath(), 'a+', 0o600);
  try {
    const { size } = fstatSync(file);
    // A line that a stop has cut off stays alone; nothing was changed for it yet.
    const cutOff = size > 0 && readAt(file, size - 1, 1)[0] !== 0x0a;
    appendFileSync(file, `${cutOff ? '\n' : ''}${JSON.stringify(entry)}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/** One copied session after the other, with its last line when it has one. */
async function eachCopy(visit: (copy: Copy) => void): Promise<void> {
  if (!existsSync(copyPath())) return;
  let last: Batch | null = null;
  await streamCompleteLines(copyPath(), (line) => {
    let entry: Batch | Finished;
    try {
      entry = JSON.parse(line) as Batch | Finished;
    } catch {
      return; // cut off by a stop
    }
    if (last) visit({ batch: last, finished: 'finished' in entry ? entry : null });
    last = 'finished' in entry ? null : entry;
  });
  if (last) visit({ batch: last, finished: null });
}

/**
 * Changes the lines in place, all of them or none: false when a place has something else, or when the archive was
 * replaced by a new file meanwhile. With 'check' it only looks.
 */
function changeArchive(lines: readonly ArchiveLine[], action: 'check' | 'blank' | 'restore'): boolean {
  if (lines.length === 0) return true;
  const file = openSync(costArchivePath(), 'r+');
  try {
    const places = lines.map(({ offset, text: copied }) => {
      const text = Buffer.from(copied);
      const blank = Buffer.alloc(text.length, ' ');
      const now = readAt(file, offset, text.length);
      return { offset, now, wanted: action === 'restore' ? text : blank, known: now.equals(text) || now.equals(blank) };
    });
    if (places.some(({ known }) => !known)) return false;
    if (action === 'check') return true;
    for (const { offset, now, wanted } of places) if (!now.equals(wanted)) writeSync(file, wanted, 0, wanted.length, offset);
    fsyncSync(file);
    return fstatSync(file).ino === statSync(costArchivePath()).ino;
  } finally {
    closeSync(file);
  }
}

async function deleteRows({ session, rows }: Batch, pacer: CostWritePacer): Promise<void> {
  const db = getOverdeckDatabase();
  const remove = db.prepare('DELETE FROM cost_events WHERE id = ? AND session_id = ? AND request_id IS NULL AND source_file IS ?');
  // The backfill left the other replies of that transcript out, and its entry is the only sign of it (PAN-7848).
  const readAgain = db.prepare('DELETE FROM cost_reconcile_file_state WHERE path = ?');
  for (let next = 0; next < rows.length;) {
    const budgetMs = pacer.remainingBudgetMs();
    const [first, start] = [next, pacer.now()];
    db.transaction(() => {
      do {
        const { id, source_file: source } = rows[next++]!;
        remove.run(id, session, source);
        if (typeof source === 'string') readAgain.run(source.slice(BACKFILL.length));
      }
      while (next < rows.length && next - first < pacer.pacing.maxRowsPerTx && pacer.now() - start < budgetMs);
    })();
    await pacer.afterCommit({ heldMs: pacer.now() - start, inserted: next - first, duplicates: 0 });
  }
}

/** Steps 2 to 4; false when the archive was replaced and the lines are still there. */
async function takeOut(batch: Batch, pacer: CostWritePacer): Promise<boolean> {
  let lines = changeArchive(batch.lines, 'check');
  if (lines) {
    await deleteRows(batch, pacer);
    lines = changeArchive(batch.lines, 'blank');
  }
  appendCopy({ finished: batch.session, lines });
  return lines;
}

/** The transcripts of every session that Claude Code still has: the main one and those of its subagents. */
function transcriptsBySession(errors: DoubleCountResult['errors']): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const add = (session: string, paths: string[]) => found.set(session, [...(found.get(session) ?? []), ...paths]);
  const root = claudeProjectsRoot(process.env.HOME || homedir());
  if (!existsSync(root)) return found;
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    for (const entry of readdirSync(join(root, project.name), { withFileTypes: true })) {
      const path = join(root, project.name, entry.name);
      if (entry.isDirectory()) {
        const subagents = listClaudeSessionSubagentTranscripts(path);
        errors.push(...subagents.errors);
        if (subagents.transcripts.length > 0) add(entry.name, subagents.transcripts);
      } else if (entry.name.endsWith('.jsonl')) {
        add(entry.name.slice(0, -'.jsonl'.length), [path]);
      }
    }
  }
  return found;
}

interface Entry extends StoredEntry { offset: number; length: number }
type Groups = Map<string, Entry[]>;

interface ArchiveEvent {
  ts?: string; sessionId?: string; requestId?: string; source?: string; model?: string;
  input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number;
}
const archiveKey = (event: ArchiveEvent) => replyKey(event.model, [event.input, event.output, event.cacheRead, event.cacheWrite]);

function pushTo<Value>(groups: Map<string, Value[]>, key: string, value: Value): void {
  const group = groups.get(key);
  if (group) group.push(value);
  else groups.set(key, [value]);
}

/** What `pan cost backfill` writes as the source, before the path of the transcript. */
const BACKFILL = 'reconciler:';

/**
 * The archive entries of the `wanted` sessions without any id, by session and `replyKey`: of the recorder and of the
 * backfill. Without an entry of the backfill only groups of two and more are kept.
 */
async function groupsInArchive(wanted: { has(session: string): boolean }): Promise<Map<string, Groups>> {
  const sessions = new Map<string, Groups>();
  if (!existsSync(costArchivePath())) return sessions;
  const withBackfill = new Set<string>();
  await streamCompleteLines(costArchivePath(), (line, endOffset, offset) => {
    // The archive has more than a million lines: look at the id before the line is parsed.
    const session = /"sessionId":"([^"]+)"/.exec(line)?.[1];
    if (session === undefined || !wanted.has(session) || line.includes('"requestId":')) return;
    let event: ArchiveEvent;
    try {
      event = JSON.parse(line) as ArchiveEvent;
    } catch {
      return;
    }
    const ts = Date.parse(event.ts ?? '');
    if (event.sessionId !== session || !Number.isFinite(ts)) return;
    const backfilled = event.source?.startsWith(BACKFILL) === true;
    if (event.source !== undefined && !backfilled) return;
    if (backfilled) withBackfill.add(session);
    const groups = sessions.get(session) ?? new Map<string, Entry[]>();
    pushTo(groups, archiveKey(event), { ts, backfilled, offset, length: endOffset - 1 - offset });
    sessions.set(session, groups);
  });
  for (const [session, groups] of sessions) {
    if (withBackfill.has(session)) continue;
    for (const [key, group] of groups) if (group.length < 2) groups.delete(key);
    if (groups.size === 0) sessions.delete(session);
  }
  return sessions;
}

interface StoredRow extends StoredEntry { row: Row }
function rowsOf(session: string): Map<string, StoredRow[]> {
  const groups = new Map<string, StoredRow[]>();
  const rows = getOverdeckDatabase()
    .prepare('SELECT * FROM cost_events WHERE session_id = ? AND request_id IS NULL ORDER BY ts, id')
    .all(session) as Row[];
  for (const row of rows) {
    const backfilled = (row.source_file as string | null)?.startsWith(BACKFILL) === true;
    if (row.source_file !== null && !backfilled) continue;
    const key = replyKey(row.model as string | null, [row.input, row.output, row.cache_read, row.cache_write] as Array<number | null>);
    pushTo(groups, key, { ts: row.ts as number, backfilled, row });
  }
  return groups;
}

class ArchiveReplaced extends Error {}

/** Step 1 for one session, or null when nothing is proven to be too many. */
function makeBatch(session: string, groups: Groups, proof: SessionProof): Batch | null {
  const stored = rowsOf(session);
  const keys = new Set([...groups.keys(), ...stored.keys()]);
  const surplus = surplusOfSession(groups, keys, proof);
  const rows = surplusOfSession(stored, keys, proof);
  if (surplus.length === 0 && rows.length === 0) return null;
  let usd = 0;
  const lines: ArchiveLine[] = [];
  const file = openSync(costArchivePath(), 'r');
  try {
    for (const { key, offset, length } of surplus) {
      const before = offset === 0 ? 0 : 1;
      const text = readAt(file, offset - before, length + before).toString('utf8');
      let event: ArchiveEvent = {};
      try {
        event = JSON.parse(text) as ArchiveEvent;
      } catch { /* another file: the check below says it */ }
      if (event.sessionId !== session || archiveKey(event) !== key || (before === 1 && text[0] !== '\n')) throw new ArchiveReplaced();
      usd += event.cost ?? 0;
      lines.push({ offset: offset - before, text });
    }
  } finally {
    closeSync(file);
  }
  const times = [...surplus, ...rows].map(({ ts }) => ts).sort((a, b) => a - b);
  return { session, lines, rows: rows.map(({ row }) => row), usd, from: new Date(times[0]!).toISOString(), to: new Date(times.at(-1)!).toISOString() };
}

/**
 * Corrects as many sessions as fit in `maxMs`, at least one, and goes on after them the next time.
 *
 * `proof` replaces the transcripts: the replies of each session, as `proofOfSession` gives them. It says nothing about
 * entries of the backfill. It is for transcripts that are only in a backup, and it comes after the normal run, so that never two runs write at once.
 */
export async function correctDoubleCounts(opts: {
  maxMs: number;
  now?: () => number;
  proof?: ReadonlyMap<string, TranscriptReplies>;
  pacer?: CostWritePacer;
}): Promise<DoubleCountResult> {
  const now = opts.now ?? Date.now;
  const state = readState();
  const result: DoubleCountResult = { done: false, remaining: 0, sessions: 0, entries: 0, removedUsd: 0, errors: [] };
  if (opts.proof && !state.done) throw new Error('The correction from the transcripts has not ended yet');
  if (state.restored || (state.done && !opts.proof)) return { ...result, done: state.done };

  const pacer = opts.pacer ?? createCostWritePacer();
  const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err);
  const stopped = (path: string, reason: string, remaining: number): DoubleCountResult => {
    result.errors.push({ path, error: `${reason}; the next run goes on` });
    return { ...result, remaining };
  };
  const replaced = (remaining: number) => stopped(costArchivePath(), 'was replaced while it was corrected', remaining);
  /** Steps 2 to 4, after `copy` for step 1. Null, or the result with which the run ends here. */
  const finish = async (batch: Batch, remaining: number, copy?: () => void): Promise<DoubleCountResult | null> => {
    try {
      copy?.();
      if (!await takeOut(batch, pacer)) return replaced(remaining);
      addTo(state, batch);
      saveState(state);
    } catch (err) {
      return stopped(batch.session, messageOf(err), remaining);
    }
    result.sessions += 1;
    result.entries += batch.lines.length;
    result.removedUsd += batch.usd;
    return null;
  };

  let unfinished: Batch | undefined;
  Object.assign(state, noTotals());
  await eachCopy(({ batch, finished }) => {
    unfinished = finished ? undefined : batch;
    if (finished?.lines) addTo(state, batch);
  });
  const end = unfinished && await finish(unfinished, 1);
  if (end) return end;

  const transcripts = opts.proof ? null : transcriptsBySession(result.errors);
  const sessions = await groupsInArchive(opts.proof ?? transcripts!);
  const chosen = [...sessions.keys()].sort().filter((session) => opts.proof || session > state.after);
  const start = now(); // the archive was read by now, which takes as long for one session as for all
  for (const [i, session] of chosen.entries()) {
    if (i > 0 && now() - start >= opts.maxMs) return { ...result, remaining: chosen.length - i };
    let batch: Batch | null = null;
    try {
      const proof = opts.proof ? { replies: opts.proof.get(session)!, whole: false } : await proofOfSession(transcripts!.get(session)!);
      batch = makeBatch(session, sessions.get(session)!, proof);
    } catch (err) {
      if (err instanceof ArchiveReplaced) return replaced(chosen.length - i);
      // Left as it is, and not tried again in each run: a transcript that cannot be read proves nothing.
      result.errors.push({ path: session, error: messageOf(err) });
    }
    if (batch !== null) {
      const found = batch;
      const ended = await finish(found, chosen.length - i, () => appendCopy(found));
      if (ended) return ended;
    }
    if (!opts.proof) {
      state.after = session;
      saveState(state);
    }
  }
  state.done = true;
  saveState(state);
  return { ...result, done: true };
}

export interface RestoreResult {
  sessions: number;
  lines: number;
  rows: number;
  usd: number;
  /** Rows of the copy that are not in the database afterwards; always 0 without `write`. */
  missingRows: number;
  /** Where the copy is now, or null when nothing was written. */
  keptAs: string | null;
}

/** Puts back everything that was taken out, from the copy alone. Without `write` it only counts. */
export async function restoreDoubleCounts(opts: { write: boolean; now?: () => number }): Promise<RestoreResult> {
  const state = readState();
  if (!state.done && existsSync(copyPath())) throw new Error('The correction is still running. Please try again when it has ended.');
  const result: RestoreResult = { sessions: 0, lines: 0, rows: 0, usd: 0, missingRows: 0, keptAs: null };
  // First, so that a stop in the middle does not let anything be taken out again.
  if (opts.write && existsSync(copyPath())) saveState({ ...state, restored: true });
  const rowIds = new Set<unknown>();
  await eachCopy(({ batch, finished }) => {
    const linesAreOut = finished?.lines !== false;
    for (const row of batch.rows) rowIds.add(row.id);
    result.sessions += linesAreOut ? 1 : 0;
    result.lines += linesAreOut ? batch.lines.length : 0;
    result.usd += linesAreOut ? batch.usd : 0;
    if (!opts.write) return;
    const db = getOverdeckDatabase();
    db.transaction(() => {
      for (const row of batch.rows) {
        const columns = Object.keys(row);
        db.prepare(`INSERT OR IGNORE INTO cost_events (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row));
      }
    })();
    const present = db.prepare('SELECT 1 FROM cost_events WHERE id = ? AND session_id = ?');
    result.missingRows += batch.rows.filter((row) => present.get(row.id, batch.session) === undefined).length;
    if (linesAreOut && !changeArchive(batch.lines, 'restore')) {
      // The archive was replaced since: the offsets mean nothing any more, so the lines go to its end.
      appendFileSync(costArchivePath(), batch.lines.map(({ text }) => `${text.trim()}\n`).join(''));
    }
  });
  result.rows = rowIds.size;
  if (opts.write && existsSync(copyPath())) {
    const time = new Date((opts.now ?? Date.now)()).toISOString().replaceAll(':', '-');
    result.keptAs = copyPath().replace(/\.jsonl$/, `-restored-${time}.jsonl`);
    renameSync(copyPath(), result.keptAs);
  }
  return result;
}
