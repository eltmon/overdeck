/**
 * Correct the recorded cost of past Claude sessions from their transcripts (PAN-7459).
 *
 * Before PAN-7459 a request was stored without its advisor calls and with every
 * cache write priced as a 5-minute write. This sweep reads the transcripts that
 * still exist, newest first, and only adds to the two cost stores:
 *
 * - the advisor calls of each stored request, attributed like that request;
 * - for a stored request whose last transcript line has more tokens than its row, the difference (PAN-7898, late-usage.ts);
 * - requests of a recorded session that have no row (mostly the last reply: no
 *   tool call follows it, so the hook did not run);
 * - correction events: only the cost difference of 1-hour cache writes, zero
 *   tokens, one per file, hour and identity.
 *
 * Then it fills `cache_write_1h` and `context_tokens` of the old rows. A row with
 * a number there is never corrected again, so the order is started marker, events,
 * columns, file state. A correction event's id names its file, but a second
 * transcript can hold the same requests (a fork, or a subagent that starts with its
 * parent's). So a file that stopped between its events and its columns blocks every
 * other file: the run ends, and the next one first repeats that file over exactly
 * the bytes it read. It makes the same event ids, which both stores drop.
 *
 * A session Overdeck has no row of is left alone: the history before the rename
 * was left out on purpose (`token-spend-report` skill). Never read files in
 * parallel. Runs in the database worker.
 */
import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';

import { calculateCost, getPricing, type AIProvider } from '../cost.js';
import type { CostEvent as StoredCostEvent } from '../overdeck/cost.js';
import { createCostWritePacer, type CostWritePacer } from '../overdeck/cost-batch.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { claudeProjectsRoot, listClaudeSubagentTranscripts } from '../runtimes/storage/claude-code.js';
import { ADVISOR_SESSION_TYPE, extractCostEventsFromLine } from './claude-cost-lines.js';
import { CACHE_TTL_ID_PREFIX } from './correction-ids.js';
import { readCursorPrefixHash, verifiedTailOffset } from './cursor-prefix.js';
import type { CostEvent } from './events.js';
import { isLateUsageRemoved, lateUsageEvent, listLateUsage, settleLateUsage, type StoredUsage } from './late-usage.js';
import { pricingModelId } from './read-pricing.js';
import { recordOverdeckCostEvents, toOverdeckCostEvent } from './reconciler.js';
import { loadAllFileReconcileStates, lookupFileReconcileState, recordFileReconcileState, resolveIncrementalOffset, type FileReconcileState } from './skip-cache.js';
import { streamCompleteLines } from './transcript-line-stream.js';

const HOUR_MS = 60 * 60 * 1000;
/** A transcript that changed more recently still has its hook at work. */
const SETTLED_MS = HOUR_MS;
const FILL_ROWS_PER_TX = 500;

export interface ClaudeCostCorrectionResult {
  filesRead: number;
  /** Stored requests whose last line had more tokens than the row (PAN-7898). */
  lateUsage: number;
  /** Files left for the next run because `maxMs` was over. */
  remaining: number;
  /** Stored requests whose cache-write duration is now known. */
  corrected: number;
  advisorCalls: number;
  missingRequests: number;
  addedUsd: number;
  errors: Array<{ path: string; error: string }>;
}

/** Which bytes of a file are read; the values its state is saved with. */
interface FileStat { mtimeMs: number; size: number; ino: number }

interface Transcript {
  path: string;
  sessionId: string;
  subagent: boolean;
  stat: FileStat;
  state: FileReconcileState | null;
  /** Set when this run repeats a file that was started and not finished. */
  resumeFrom?: number;
}

interface StoredRow extends StoredUsage {
  ts: number;
  issue_id: string | null;
  agent_id: string | null;
  session_id: string | null;
  session_type: string | null;
  provider: string | null;
  source_file: string | null;
  account_key: string | null;
  context_tokens: number | null;
  effort: StoredCostEvent['effort'];
}

const ROW_COLUMNS = `ts, issue_id, agent_id, session_id, session_type, provider, model, input, output, cache_read, cache_write, cost,
  source_file, account_key, cache_write_1h, context_tokens, effort`;

const sha16 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Every settled transcript that changed since it was last read and belongs to a recorded session, newest first. */
function listTranscripts(nowMs: number, states: Map<string, FileReconcileState>, errors: ClaudeCostCorrectionResult['errors']): Transcript[] {
  const root = claudeProjectsRoot(process.env.HOME || homedir());
  // memory-extraction rows carry the id of the session they describe, not of one Overdeck recorded.
  const isRecorded = getOverdeckDatabase()
    .prepare("SELECT 1 FROM cost_events WHERE session_id = ? AND COALESCE(session_type, '') <> 'memory-extraction' LIMIT 1");
  const found: Transcript[] = [];
  const consider = (path: string, sessionId: string, subagent: boolean) => {
    let stat: FileStat;
    try {
      stat = statSync(path);
    } catch {
      return; // deleted since it was listed
    }
    if (nowMs - stat.mtimeMs < SETTLED_MS) return;
    const state = states.get(statePath(path, subagent)) ?? null;
    if (resolveIncrementalOffset(state, stat).unchanged) return;
    if (isRecorded.get(sessionId) === undefined) return;
    found.push({ path, sessionId, subagent, stat, state });
  };

  let projects: string[];
  try {
    projects = readdirSync(root);
  } catch {
    return [];
  }
  for (const project of projects) {
    const dir = join(root, project);
    let files: string[];
    try {
      files = readdirSync(dir).filter((file) => file.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const file of files) consider(join(dir, file), basename(file, '.jsonl'), false);
    const subagents = listClaudeSubagentTranscripts(dir);
    errors.push(...subagents.errors);
    for (const { path, parentSessionId } of subagents.transcripts) consider(path, parentSessionId, true);
  }
  return found.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.path.localeCompare(b.path));
}

/** Subagent transcripts have a key of their own since PAN-7898, so that each is read from its beginning once more. */
const statePath = (path: string, subagent: boolean) => `claude-correction:${subagent ? 'last-line:' : ''}${path}`;
/** At most one row has this prefix: the file whose correction events may be stored while its columns are not filled. */
const STARTED = 'claude-correction-started:';

/** The bytes a started file read, so that a repeat gives the same events: `byteOffset` to `size`. */
async function markStarted(file: Transcript, startOffset: number): Promise<void> {
  recordFileReconcileState({
    path: STARTED + file.path,
    mtimeMs: file.stat.mtimeMs,
    size: file.stat.size,
    verdict: 'imported',
    inode: file.stat.ino,
    byteOffset: startOffset,
    prefixHash: await readCursorPrefixHash(file.path, file.stat.size),
  });
}

function clearStarted(path: string): void {
  getOverdeckDatabase().prepare('DELETE FROM cost_reconcile_file_state WHERE path = ?').run(STARTED + path);
}

/** The file that was started and not finished, to be repeated first; null when there is none. */
async function unfinishedTranscript(
  states: Map<string, FileReconcileState>,
  errors: ClaudeCostCorrectionResult['errors'],
): Promise<Transcript | null> {
  const marker = [...states.values()].find((state) => state.path.startsWith(STARTED));
  if (!marker) return null;
  const path = marker.path.slice(STARTED.length);
  if (marker.prefixHash === null || (await readCursorPrefixHash(path, marker.size)) !== marker.prefixHash) {
    // Deleted or rewritten since: it cannot be repeated, and it must not block the other files for ever.
    clearStarted(path);
    errors.push({ path, error: 'changed before its cost correction was finished' });
    return null;
  }
  const subagents = path.lastIndexOf(`${sep}subagents${sep}`);
  return {
    path,
    sessionId: subagents === -1 ? basename(path, '.jsonl') : basename(path.slice(0, subagents)),
    subagent: subagents !== -1,
    stat: { mtimeMs: marker.mtimeMs, size: marker.size, ino: marker.inode ?? 0 },
    state: states.get(statePath(path, subagents !== -1)) ?? null,
    resumeFrom: marker.byteOffset ?? 0,
  };
}

/** What the 1-hour part of the cache writes costs above the 5-minute price, at today's prices. */
function surcharge(request: CostEvent): number {
  const pricing = getPricing(request.provider as AIProvider, pricingModelId(request.model));
  if (!pricing) return 0;
  const tokens = {
    inputTokens: request.input, outputTokens: request.output, cacheReadTokens: request.cacheRead, cacheWriteTokens: request.cacheWrite,
  };
  return calculateCost({ ...tokens, cacheWrite1hTokens: request.cacheWrite1h }, pricing) - calculateCost(tokens, pricing);
}

/** `event` with the issue, agent, session and account of a stored row. */
function attributed(event: CostEvent, row: StoredRow, sourceFile: string | null, sessionType: string): StoredCostEvent {
  return {
    ...toOverdeckCostEvent({ ...event, sessionType, accountKey: row.account_key ?? undefined }, ''),
    issueId: row.issue_id as StoredCostEvent['issueId'],
    agentId: row.agent_id,
    sessionId: row.session_id,
    sourceFile,
  };
}

/** `request` with the counts of the stored row: a later line can have more cache writes, and those belong to its late entry. */
function storedPart(request: CostEvent, row: StoredRow): CostEvent {
  const cacheWrite = row.cache_write ?? 0;
  return {
    ...request, input: row.input ?? 0, output: row.output ?? 0, cacheRead: row.cache_read ?? 0, cacheWrite,
    cacheWrite1h: Math.min(request.cacheWrite1h ?? 0, cacheWrite),
  };
}

interface Remembered { request: CostEvent; row: StoredRow }

/** A stored event while its sums still grow. */
type CorrectionEvent = { -readonly [Key in keyof StoredCostEvent]: StoredCostEvent[Key] } & { cacheWrite1h: number; cacheWriteKnown: number };

/** One event per UTC hour and identity: only the cost difference, and the tokens whose duration is now known. */
function correctionEvents(remembered: Remembered[], path: string, startOffset: number): StoredCostEvent[] {
  const groups = new Map<string, CorrectionEvent>();
  for (const { request, row } of remembered) {
    if (!(row.cost! > 0)) continue; // stored without a price: priced when read
    const identity = [
      Math.floor(row.ts / HOUR_MS), row.provider, row.model, row.issue_id, row.agent_id, row.session_id, row.session_type, row.account_key, row.source_file,
    ];
    const key = JSON.stringify(identity);
    let group = groups.get(key);
    if (!group) {
      group = {
        ts: new Date(row.ts),
        issueId: row.issue_id as StoredCostEvent['issueId'],
        agentId: row.agent_id,
        sessionId: row.session_id,
        sessionType: row.session_type,
        provider: row.provider,
        model: row.model,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        requestId: `${CACHE_TTL_ID_PREFIX}${sha16(path)}:${startOffset}:${sha16(key)}`,
        sourceFile: row.source_file,
        accountKey: row.account_key,
        cacheWrite1h: 0,
        correction: 'cache-ttl',
        cacheWriteKnown: 0,
      };
      groups.set(key, group);
    }
    if (row.ts < group.ts.getTime()) group.ts = new Date(row.ts);
    group.cost += surcharge(request);
    group.cacheWrite1h += request.cacheWrite1h ?? 0;
    // The usage ledger counts an unknown duration only for Claude's own provider.
    if (row.provider === 'anthropic') group.cacheWriteKnown += row.cache_write ?? 0;
  }
  return [...groups.values()]
    // Without an event at cost 0 the tokens would stay marked as unknown.
    .filter((group) => group.cost !== 0 || group.cacheWriteKnown > 0)
    .map((group) => ({ ...group, cost: Math.round(group.cost * 1e6) / 1e6 }));
}

async function fillColumns(remembered: Remembered[], pacer: CostWritePacer): Promise<number> {
  const db = getOverdeckDatabase();
  const update = db.prepare(`UPDATE cost_events SET cache_write_1h = ?, context_tokens = COALESCE(context_tokens, ?)
    WHERE request_id = ? AND cache_write_1h IS NULL`);
  let filled = 0;
  for (let offset = 0; offset < remembered.length; offset += FILL_ROWS_PER_TX) {
    const start = pacer.now();
    db.transaction(() => {
      for (const { request } of remembered.slice(offset, offset + FILL_ROWS_PER_TX)) {
        filled += Number(update.run(request.cacheWrite1h, request.contextTokens ?? null, request.requestId).changes);
      }
    })();
    await pacer.afterCommit({ heldMs: pacer.now() - start, inserted: 0, duplicates: 0 });
  }
  return filled;
}

/** Requests a subagent transcript shares with its parent have no context size when the subagent was read first. */
function fillContext(requests: CostEvent[]): void {
  if (requests.length === 0) return;
  const db = getOverdeckDatabase();
  const update = db.prepare('UPDATE cost_events SET context_tokens = ? WHERE request_id = ? AND context_tokens IS NULL');
  db.transaction(() => {
    for (const request of requests) update.run(request.contextTokens, request.requestId);
  })();
}

async function correctTranscript(file: Transcript, pacer: CostWritePacer, result: ClaudeCostCorrectionResult): Promise<void> {
  const db = getOverdeckDatabase();
  const plan = resolveIncrementalOffset(file.state, file.stat);
  const startOffset = file.resumeFrom ?? await verifiedTailOffset(file.path, file.state, plan.unchanged ? 0 : plan.startOffset);

  /**
   * Each request of the file once, in the order of their first lines, with its advisor calls. The last line of a reply
   * counts: an earlier one can be from before the reply was finished, without an advisor call that came later (PAN-7898).
   */
  const byId = new Map<string, { request: CostEvent; advisor: CostEvent[]; row: StoredRow | undefined }>();
  const rowOf = db.prepare(`SELECT ${ROW_COLUMNS} FROM cost_events WHERE request_id = ?`);
  const read = await streamCompleteLines(file.path, (line) => {
    if (!line.includes('"usage"')) return; // most lines: do not parse them
    const [request, ...advisor] = extractCostEventsFromLine(line, {
      agentId: '', issueId: '', sessionType: '', sessionId: file.sessionId, messageIdFallback: file.subagent,
    });
    // Without a request id nothing says whether the request is already stored.
    if (!request?.requestId || request.sessionType === ADVISOR_SESSION_TYPE) return;
    const row = byId.has(request.requestId) ? byId.get(request.requestId)!.row : rowOf.get(request.requestId) as StoredRow | undefined;
    byId.set(request.requestId, { request, advisor, row });
  }, { startOffset, endExclusive: file.stat.size });
  const requests = [...byId.values()];

  const anyRow = () => db
    .prepare(`SELECT ${ROW_COLUMNS} FROM cost_events
      WHERE session_id = ? AND COALESCE(session_type, '') NOT IN ('memory-extraction', '${ADVISOR_SESSION_TYPE}') LIMIT 1`)
    .get(file.sessionId) as StoredRow | undefined;

  const added: StoredCostEvent[] = [];
  const missing = new Set<string>();
  const remembered: Remembered[] = [];
  const withoutContext: CostEvent[] = [];
  /** The ids of what only a later line said, so that a person can take it out again. */
  const late = new Set<string>();
  const lateRemoved = isLateUsageRemoved();
  // A request without a row is attributed like the stored one before it, else like the first one after it.
  let like = requests.find((entry) => entry.row)?.row ?? anyRow();
  for (const { request, advisor, row } of requests) {
    like = row ?? like;
    if (!like) break;
    const sourceFile = row ? row.source_file : `reconciler:${file.path}`;
    let stored: StoredUsage | undefined = row;
    if (!row) {
      missing.add(request.requestId!);
      added.push(attributed(request, like, sourceFile, like.session_type ?? 'unknown'));
    } else if (row.cache_write_1h === null && request.cacheWrite1h !== undefined) {
      const known = storedPart(request, row);
      remembered.push({ request: known, row });
      stored = { ...row, cache_write_1h: known.cacheWrite1h ?? 0 };
    } else if (row.context_tokens === null && request.contextTokens !== undefined) {
      withoutContext.push(request);
    }
    const more = stored && !lateRemoved ? lateUsageEvent(request, stored) : null;
    if (more) {
      late.add(more.requestId!);
      added.push({ ...attributed(more, row!, sourceFile, row!.session_type ?? 'unknown'), ts: new Date(row!.ts), effort: row!.effort });
    }
    if (row && file.subagent && lateRemoved) continue;
    for (const call of advisor) {
      if (row && file.subagent) late.add(call.requestId!);
      added.push(attributed(call, like, sourceFile, ADVISOR_SESSION_TYPE));
    }
  }

  // After a stop, what the last run stored is in the database: it is not counted or written again.
  const isStored = db.prepare('SELECT 1 FROM cost_events WHERE request_id = ?');
  const corrections = correctionEvents(remembered, file.path, startOffset);
  const events = [...added, ...corrections].filter((event) => isStored.get(event.requestId) === undefined);
  // The other events are named after their request, so any file may repeat them.
  if (corrections.length > 0) await markStarted(file, startOffset);
  const lateEvents = events.filter((event) => late.has(event.requestId!));
  listLateUsage(lateEvents);
  await recordOverdeckCostEvents(events, { pacer });
  result.corrected += await fillColumns(remembered, pacer);
  fillContext(withoutContext);
  recordFileReconcileState({
    path: statePath(file.path, file.subagent),
    mtimeMs: file.stat.mtimeMs,
    size: file.stat.size,
    verdict: requests.length > 0 ? 'imported' : 'no-usage',
    inode: file.stat.ino,
    byteOffset: read.endOffset,
    prefixHash: await readCursorPrefixHash(file.path, read.endOffset),
  });
  if (corrections.length > 0 || file.resumeFrom !== undefined) clearStarted(file.path);

  for (const event of events) {
    result.addedUsd += event.cost;
    if (event.correction === 'late-usage') result.lateUsage++;
    else if (event.sessionType === ADVISOR_SESSION_TYPE) result.advisorCalls++;
    else if (missing.has(event.requestId!)) result.missingRequests++;
  }
  if (read.oversizedLines > 0) result.errors.push({ path: file.path, error: `skipped ${read.oversizedLines} line(s) that are too long to read` });
}

/**
 * Correct as many transcripts as fit in `maxMs`; a started file is always
 * finished, and at least one is read. A file that fails keeps no state, so a
 * later run reads it again. When it had already stored correction events, the
 * run ends there and the next one starts with it.
 */
export async function correctClaudeCosts(opts: { maxMs: number; now?: () => number }): Promise<ClaudeCostCorrectionResult> {
  const now = opts.now ?? Date.now;
  const start = now();
  const result: ClaudeCostCorrectionResult = {
    filesRead: 0, remaining: 0, corrected: 0, lateUsage: 0, advisorCalls: 0, missingRequests: 0, addedUsd: 0, errors: [],
  };
  const states = loadAllFileReconcileStates();
  const unfinished = await unfinishedTranscript(states, result.errors);
  const files = listTranscripts(start, states, result.errors);
  if (unfinished) {
    const listed = files.findIndex((file) => file.path === unfinished.path);
    if (listed !== -1) files.splice(listed, 1);
    files.unshift(unfinished);
  }
  const pacer = createCostWritePacer();
  for (const [index, file] of files.entries()) {
    if (index > 0 && now() - start >= opts.maxMs) {
      result.remaining = files.length - index;
      break;
    }
    try {
      await correctTranscript(file, pacer, result);
    } catch (err) {
      result.errors.push({ path: file.path, error: errorText(err) });
      if (lookupFileReconcileState(STARTED + file.path)) {
        result.remaining = files.length - index;
        break;
      }
    }
    result.filesRead++;
  }
  try {
    await settleLateUsage();
  } catch (err) {
    result.errors.push({ path: 'late-usage.jsonl', error: errorText(err) }); // the next run does it
  }
  return result;
}
