/**
 * Correct the recorded cost of past Claude sessions from their transcripts (PAN-7459).
 *
 * Before PAN-7459 a request was stored without its advisor calls and with every
 * cache write priced as a 5-minute write. This sweep reads the transcripts that
 * still exist, newest first, and only adds to the two cost stores:
 *
 * - the advisor calls of each stored request, attributed like that request;
 * - requests of a recorded session that have no row (mostly the last reply: no
 *   tool call follows it, so the hook did not run);
 * - correction events: only the cost difference of 1-hour cache writes, zero
 *   tokens, one per file, hour and identity.
 *
 * Then it fills `cache_write_1h` and `context_tokens` of the old rows. A row with
 * a number there is never corrected again, so the order is events, columns, file
 * state: after a stop at any point the next run makes the same event ids, which
 * both stores drop as duplicates.
 *
 * A session Overdeck has no row of is left alone: the history before the rename
 * was left out on purpose (`token-spend-report` skill). One file at a time: a
 * forked transcript repeats request ids, and only the filled columns stop a
 * second correction. Runs in the database worker.
 */
import { createHash } from 'node:crypto';
import { readdirSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { calculateCost, getPricing, type AIProvider } from '../cost.js';
import type { CostEvent as StoredCostEvent } from '../overdeck/cost.js';
import { createCostWritePacer, type CostWritePacer } from '../overdeck/cost-batch.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { claudeProjectsRoot, listClaudeSubagentTranscripts } from '../runtimes/storage/claude-code.js';
import { ADVISOR_SESSION_TYPE, extractCostEventsFromLine } from './claude-cost-lines.js';
import { readCursorPrefixHash, verifiedTailOffset } from './cursor-prefix.js';
import type { CostEvent } from './events.js';
import { pricingModelId } from './read-pricing.js';
import { recordOverdeckCostEvents, toOverdeckCostEvent } from './reconciler.js';
import { loadAllFileReconcileStates, recordFileReconcileState, resolveIncrementalOffset, type FileReconcileState } from './skip-cache.js';
import { streamCompleteLines } from './transcript-line-stream.js';

const HOUR_MS = 60 * 60 * 1000;
/** A transcript that changed more recently still has its hook at work. */
const SETTLED_MS = HOUR_MS;
const FILL_ROWS_PER_TX = 500;

export interface ClaudeCostCorrectionResult {
  filesRead: number;
  /** Files left for the next run because `maxMs` was over. */
  remaining: number;
  /** Stored requests whose cache-write duration is now known. */
  corrected: number;
  advisorCalls: number;
  missingRequests: number;
  addedUsd: number;
  errors: Array<{ path: string; error: string }>;
}

interface Transcript {
  path: string;
  sessionId: string;
  subagent: boolean;
  stat: Stats;
  state: FileReconcileState | null;
}

interface StoredRow {
  ts: number;
  issue_id: string | null;
  agent_id: string | null;
  session_id: string | null;
  session_type: string | null;
  provider: string | null;
  model: string | null;
  cache_write: number | null;
  cost: number | null;
  source_file: string | null;
  account_key: string | null;
  cache_write_1h: number | null;
}

const ROW_COLUMNS = `ts, issue_id, agent_id, session_id, session_type, provider, model, cache_write, cost,
  source_file, account_key, cache_write_1h`;

const sha16 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Every settled transcript that changed since it was last read and belongs to a recorded session, newest first. */
function listTranscripts(nowMs: number, errors: ClaudeCostCorrectionResult['errors']): Transcript[] {
  const root = claudeProjectsRoot(process.env.HOME || homedir());
  const states = loadAllFileReconcileStates();
  // memory-extraction rows carry the id of the session they describe, not of one Overdeck recorded.
  const isRecorded = getOverdeckDatabase()
    .prepare("SELECT 1 FROM cost_events WHERE session_id = ? AND COALESCE(session_type, '') <> 'memory-extraction' LIMIT 1");
  const found: Transcript[] = [];
  const consider = (path: string, sessionId: string, subagent: boolean) => {
    let stat: Stats;
    try {
      stat = statSync(path);
    } catch {
      return; // deleted since it was listed
    }
    if (nowMs - stat.mtimeMs < SETTLED_MS) return;
    const state = states.get(statePath(path)) ?? null;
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
  // A stable order: a file that was interrupted comes first again before a fork of it is read.
  return found.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.path.localeCompare(b.path));
}

const statePath = (path: string) => `claude-correction:${path}`;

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
        requestId: `cache-ttl:${sha16(path)}:${startOffset}:${sha16(key)}`,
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
  const update = db.prepare('UPDATE cost_events SET cache_write_1h = ?, context_tokens = ? WHERE request_id = ? AND cache_write_1h IS NULL');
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

async function correctTranscript(file: Transcript, pacer: CostWritePacer, result: ClaudeCostCorrectionResult): Promise<void> {
  const db = getOverdeckDatabase();
  const plan = resolveIncrementalOffset(file.state, file.stat);
  const startOffset = await verifiedTailOffset(file.path, file.state, plan.unchanged ? 0 : plan.startOffset);

  /** Each request of the file once, in order, with its advisor calls. */
  const requests: Array<{ request: CostEvent; advisor: CostEvent[]; row: StoredRow | undefined }> = [];
  const seen = new Set<string>();
  const rowOf = db.prepare(`SELECT ${ROW_COLUMNS} FROM cost_events WHERE request_id = ?`);
  const read = await streamCompleteLines(file.path, (line) => {
    if (!line.includes('"usage"')) return; // most lines: do not parse them
    const [request, ...advisor] = extractCostEventsFromLine(line, {
      agentId: '', issueId: '', sessionType: '', sessionId: file.sessionId, messageIdFallback: file.subagent,
    });
    // Without a request id nothing says whether the request is already stored.
    if (!request?.requestId || request.sessionType === ADVISOR_SESSION_TYPE || seen.has(request.requestId)) return;
    seen.add(request.requestId);
    requests.push({ request, advisor, row: rowOf.get(request.requestId) as StoredRow | undefined });
  }, { startOffset, endExclusive: file.stat.size });

  const anyRow = () => db
    .prepare(`SELECT ${ROW_COLUMNS} FROM cost_events
      WHERE session_id = ? AND COALESCE(session_type, '') NOT IN ('memory-extraction', '${ADVISOR_SESSION_TYPE}') LIMIT 1`)
    .get(file.sessionId) as StoredRow | undefined;

  const added: StoredCostEvent[] = [];
  const missing = new Set<string>();
  const remembered: Remembered[] = [];
  // A request without a row is attributed like the stored one before it, else like the first one after it.
  let like = requests.find((entry) => entry.row)?.row ?? anyRow();
  for (const { request, advisor, row } of requests) {
    like = row ?? like;
    if (!like) break;
    const sourceFile = row ? row.source_file : `reconciler:${file.path}`;
    if (!row) {
      missing.add(request.requestId!);
      added.push(attributed(request, like, sourceFile, like.session_type ?? 'unknown'));
    } else if (row.cache_write_1h === null && request.cacheWrite1h !== undefined) {
      remembered.push({ request, row });
    }
    for (const call of advisor) added.push(attributed(call, like, sourceFile, ADVISOR_SESSION_TYPE));
  }

  // After a stop, what the last run stored is in the database: it is not counted or written again.
  const isStored = db.prepare('SELECT 1 FROM cost_events WHERE request_id = ?');
  const events = [...added, ...correctionEvents(remembered, file.path, startOffset)]
    .filter((event) => isStored.get(event.requestId) === undefined);
  await recordOverdeckCostEvents(events, { pacer });
  result.corrected += await fillColumns(remembered, pacer);
  recordFileReconcileState({
    path: statePath(file.path),
    mtimeMs: file.stat.mtimeMs,
    size: file.stat.size,
    verdict: requests.length > 0 ? 'imported' : 'no-usage',
    inode: file.stat.ino,
    byteOffset: read.endOffset,
    prefixHash: await readCursorPrefixHash(file.path, read.endOffset),
  });

  for (const event of events) {
    result.addedUsd += event.cost;
    if (event.sessionType === ADVISOR_SESSION_TYPE) result.advisorCalls++;
    else if (missing.has(event.requestId!)) result.missingRequests++;
  }
  if (read.oversizedLines > 0) result.errors.push({ path: file.path, error: `skipped ${read.oversizedLines} line(s) that are too long to read` });
}

/**
 * Correct as many transcripts as fit in `maxMs`; a started file is always
 * finished, and at least one is read. A file that fails keeps no state, so a
 * later run reads it again.
 */
export async function correctClaudeCosts(opts: { maxMs: number; now?: () => number }): Promise<ClaudeCostCorrectionResult> {
  const now = opts.now ?? Date.now;
  const start = now();
  const result: ClaudeCostCorrectionResult = {
    filesRead: 0, remaining: 0, corrected: 0, advisorCalls: 0, missingRequests: 0, addedUsd: 0, errors: [],
  };
  const files = listTranscripts(start, result.errors);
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
    }
    result.filesRead++;
  }
  return result;
}
