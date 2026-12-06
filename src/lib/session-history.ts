/**
 * Durable session history and transcript-candidate ordering.
 *
 * `sessions.json` is append-only, including explicit reset boundaries. The
 * separate reset marker prevents compatibility fallbacks from reviving an old
 * transcript before the next launch has established a new session identity.
 * Entries may also carry the absolute transcript path recorded at session
 * start, letting resolvers skip per-harness path guessing.
 *
 * Sync twins (PAN-3958): `appendSessionIdToHistory` (async: `appendSessionIdToHistoryAsync`) stays for
 * the launch and capture paths, which record a session's identity at the moment it is known (#4038),
 * and for synchronous contexts that cannot await:
 * - launch: src/lib/agents/spawn.ts:352, src/lib/runtimes/muse.ts:78, src/lib/acp/host.ts:176,
 *   src/lib/session-history.ts (`createFreshSessionIdentity`, sync);
 * - capture: src/lib/runtimes/codex.ts:214, src/lib/runtimes/kimi-code.ts:172,
 *   src/lib/codex/app-server-host.ts:353, src/lib/agents/activity.ts:85 (`saveSessionId`, sync);
 * - src/dashboard/server/services/agent-state-service.ts:74 (`observeSessionIndexEvent`, called from
 *   the event store's synchronous subscriber so lines land in event order).
 * Do not add new synchronous callers elsewhere; other server-reachable code uses the async variant.
 *
 * Sync reader: `readSessionIndex` (async: `readSessionIndexFile`) stays for
 * src/lib/runtimes/claude-code.ts:139 (`getSessionPath`, sync). Both share one
 * per-path incremental fold, so either reads only the bytes appended since the
 * last read of that file (PAN-5812).
 */
import { randomUUID } from 'crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { appendFile, mkdir, open, readFile, stat } from 'node:fs/promises';
import { join } from 'path';
import { isEffortLevel, type EffortLevel, type HarnessTranscriptKind } from '@overdeck/contracts';
import { getOverdeckHome } from './paths.js';
import { getHarnessBehavior } from './runtimes/behavior.js';
import type { RuntimeName } from './runtimes/types.js';
import { logAgentLifecycle } from './persistent-logger.js';

export const SESSION_RESET_MARKER = 'session-reset';

export function isSessionResetMarker(agentId: string): boolean {
  return existsSync(join(getOverdeckHome(), 'agents', agentId, SESSION_RESET_MARKER));
}

export function clearSessionResetMarker(agentId: string): void {
  try {
    unlinkSync(join(getOverdeckHome(), 'agents', agentId, SESSION_RESET_MARKER));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return; // absent for normal launches
    throw error;
  }
}

export interface SessionIndexEntry {
  sessionId: string;
  at: string;
  source: string;
  harness?: string;
  model?: string;
  /** The reasoning-effort level the launch ran at (PAN-4259); absent on legacy/unknown entries. */
  effort?: EffortLevel;
  /** Absolute transcript path recorded at session start, when known. */
  path?: string;
}

export type TranscriptCandidateKind = 'claude' | 'codex' | 'pi' | 'ohmypi' | 'acp' | 'kimi' | 'muse' | 'prime-agent';
export interface TranscriptCandidate { kind: TranscriptCandidateKind; path: string; model?: string }

export interface TranscriptCandidateSources {
  entries: readonly SessionIndexEntry[];
  currentHarness?: string | null;
  indexedPaths: ReadonlyMap<string, string>;
  /** Fallback candidate for the current harness when no indexed entry has a path yet. */
  stateDerived?: readonly TranscriptCandidate[];
}

export function transcriptCandidateKey(kind: TranscriptCandidateKind, sessionId: string): string {
  return `${kind}:${sessionId}`;
}

const CANDIDATE_KIND_BY_TRANSCRIPT: Record<HarnessTranscriptKind, TranscriptCandidateKind> = {
  'claude-jsonl': 'claude',
  'ohmypi-jsonl': 'ohmypi',
  'codex-rollout-jsonl': 'codex',
  'acp-jsonl': 'acp',
  'kimi-wire-jsonl': 'kimi',
  'muse-jsonl': 'muse',
  'prime-agent-jsonl': 'prime-agent',
};

/** Harnesses whose candidate kind is narrower than their transcript kind: pi shares omp's JSONL but keeps the pi parser (PAN-5212). */
const CANDIDATE_KIND_BY_HARNESS: Readonly<Record<string, TranscriptCandidateKind>> = { pi: 'pi' };

export function transcriptCandidateKind(harness: string | null | undefined): TranscriptCandidateKind {
  if (harness && Object.hasOwn(CANDIDATE_KIND_BY_HARNESS, harness)) return CANDIDATE_KIND_BY_HARNESS[harness]!;
  return CANDIDATE_KIND_BY_TRANSCRIPT[getHarnessBehavior(harness as Parameters<typeof getHarnessBehavior>[0]).transcriptKind];
}

/** Untagged legacy entries predate harness metadata and may belong to Claude. */
export function transcriptCandidateKinds(
  entryHarness: string | null | undefined,
  currentHarness: string | null | undefined,
): TranscriptCandidateKind[] {
  if (entryHarness) return [transcriptCandidateKind(entryHarness)];
  const current = transcriptCandidateKind(currentHarness);
  return current === 'claude' ? ['claude'] : [current, 'claude'];
}

/** Pure authority ordering shared by transcript adapters. */
export function orderedTranscriptCandidates(sources: TranscriptCandidateSources): TranscriptCandidate[] {
  const candidates: TranscriptCandidate[] = [];
  const legacyClaudeFallbacks: TranscriptCandidate[] = [];
  for (const entry of [...sources.entries].reverse()) {
    for (const kind of transcriptCandidateKinds(entry.harness, sources.currentHarness)) {
      const path = sources.indexedPaths.get(transcriptCandidateKey(kind, entry.sessionId));
      if (!path) continue;
      const candidate = { kind, path, ...(entry.model ? { model: entry.model } : {}) };
      if (!entry.harness && kind === 'claude' && transcriptCandidateKind(sources.currentHarness) !== 'claude') {
        legacyClaudeFallbacks.push(candidate);
      } else candidates.push(candidate);
    }
  }
  candidates.push(...sources.stateDerived ?? []);
  candidates.push(...legacyClaudeFallbacks);

  const seen = new Set<string>();
  return candidates.filter(({ kind, path }) => {
    const key = `${kind}:${path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeSessionEntry(value: unknown, legacy = false): SessionIndexEntry | null {
  if (legacy && typeof value === 'string' && value.trim()) {
    return { sessionId: value.trim(), at: '', source: 'legacy-index' };
  }
  if (!value || typeof value !== 'object') return null;
  const entry = value as Partial<SessionIndexEntry>;
  if (typeof entry.sessionId !== 'string' || !entry.sessionId.trim()) return null;
  return {
    sessionId: entry.sessionId.trim(),
    at: typeof entry.at === 'string' ? entry.at : '',
    source: typeof entry.source === 'string' ? entry.source : 'unknown',
    ...(typeof entry.harness === 'string' && entry.harness.trim() ? { harness: entry.harness.trim() } : {}),
    ...(typeof entry.model === 'string' && entry.model.trim() ? { model: entry.model.trim() } : {}),
    ...(isEffortLevel(entry.effort) ? { effort: entry.effort } : {}),
    ...(typeof entry.path === 'string' && entry.path.trim() ? { path: entry.path.trim() } : {}),
  };
}

/**
 * The running result of applying `sessions.json` records in order (PAN-5812):
 * the newest entry per session id, in last-seen order, and the time of the
 * latest timed reset.
 */
interface SessionIndexFoldState {
  byId: Map<string, SessionIndexEntry>;
  resetAt: number | null;
}

function emptySessionIndexState(): SessionIndexFoldState {
  return { byId: new Map(), resetAt: null };
}

/**
 * One record of the index: a `reset: true` record clears every entry before
 * it and, when its `at` parses, becomes the latest reset time; any other
 * record replaces its session id's entry, keeping an earlier `path` when it
 * has none.
 */
function applySessionIndexRecord(state: SessionIndexFoldState, value: unknown, legacy = false): void {
  if (value && typeof value === 'object' && (value as { reset?: unknown }).reset === true) {
    state.byId.clear();
    const at = (value as { at?: unknown }).at;
    if (typeof at === 'string') {
      const timestamp = Date.parse(at);
      if (Number.isFinite(timestamp)) state.resetAt = timestamp;
    }
    return;
  }
  const entry = normalizeSessionEntry(value, legacy);
  if (!entry) return;
  const prev = state.byId.get(entry.sessionId);
  state.byId.delete(entry.sessionId);
  state.byId.set(entry.sessionId, !entry.path && prev?.path ? { ...entry, path: prev.path } : entry);
}

function applySessionIndexLine(state: SessionIndexFoldState, line: string): void {
  if (!line.trim()) return;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return; // Append-only readers skip malformed observations and continue.
  }
  applySessionIndexRecord(state, value);
}

export function parseSessionIndex(contents: string): SessionIndexEntry[] {
  const trimmed = contents.trimStart();
  const state = emptySessionIndexState();
  let jsonLines = contents;
  if (trimmed.startsWith('[')) {
    const arrayEnd = trimmed.lastIndexOf(']');
    if (arrayEnd < 0) return [];
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(0, arrayEnd + 1));
      if (Array.isArray(parsed)) parsed.forEach((value) => applySessionIndexRecord(state, value, true));
    } catch {
      return [];
    }
    jsonLines = trimmed.slice(arrayEnd + 1);
  }
  for (const line of jsonLines.split(/\r?\n/)) applySessionIndexLine(state, line);
  return [...state.byId.values()];
}

export function latestSessionResetTime(contents: string): number | null {
  let latest: number | null = null;
  for (const line of contents.split(/\r?\n/)) {
    try {
      const value = JSON.parse(line) as { reset?: unknown; at?: unknown };
      if (value.reset === true && typeof value.at === 'string') {
        const timestamp = Date.parse(value.at);
        if (Number.isFinite(timestamp)) latest = timestamp;
      }
    } catch { /* legacy arrays and malformed observations are not reset boundaries */ }
  }
  return latest;
}

export interface SessionIndexFileResult {
  entries: SessionIndexEntry[];
  exists: boolean;
  resetAt: number | null;
}

/**
 * Per-path incremental read state of `sessions.json` (PAN-5812 FR-10). The
 * heartbeat hook appends one line per tool call, so an index reaches
 * megabytes; a reader keeps the fold and the byte offset it reached and
 * parses only what was appended since.
 *
 * - `lines`: JSON-lines content; `state` folds every complete line before
 *   `parsedUpTo`, `view` adds an unterminated trailing segment (re-read next call).
 * - `legacy`: content whose first non-space byte is `[` (the pre-JSON-lines
 *   format) is parsed in full and reused only while (ino, size, mtimeMs) match.
 * - `blank`: nothing but whitespace yet; the next change reads from byte 0.
 */
interface CachedSessionIndex {
  ino: number;
  size: number;
  mtimeMs: number;
  mode: 'lines' | 'legacy' | 'blank';
  parsedUpTo: number;
  state: SessionIndexFoldState;
  view: SessionIndexFoldState;
}

const SESSION_INDEX_CACHE_MAX = 1_024;
const sessionIndexCache = new Map<string, CachedSessionIndex>();

type SessionIndexStat = { ino: number; size: number; mtimeMs: number };
type SessionIndexReadPlan = { hit: CachedSessionIndex } | { from: number; state: SessionIndexFoldState };

function cloneSessionIndexState(state: SessionIndexFoldState): SessionIndexFoldState {
  return { byId: new Map(state.byId), resetAt: state.resetAt };
}

/** Where the next read starts: a cache hit, the end of the parsed lines, or byte 0. */
function planSessionIndexRead(path: string, st: SessionIndexStat): SessionIndexReadPlan {
  const cached = sessionIndexCache.get(path);
  if (cached && cached.ino === st.ino && cached.size === st.size && cached.mtimeMs === st.mtimeMs) return { hit: cached };
  if (cached && cached.mode === 'lines' && cached.ino === st.ino && st.size >= cached.parsedUpTo) {
    return { from: cached.parsedUpTo, state: cloneSessionIndexState(cached.state) };
  }
  return { from: 0, state: emptySessionIndexState() };
}

/** Folds `bytes` (the file from `from` to EOF) into `state` and stores the result. */
function completeSessionIndexRead(
  path: string,
  st: SessionIndexStat,
  from: number,
  state: SessionIndexFoldState,
  bytes: Buffer,
): CachedSessionIndex {
  let next: CachedSessionIndex;
  const fromStart = from === 0 ? bytes.toString('utf8') : null;
  const firstChar = fromStart?.trimStart()[0];
  if (fromStart !== null && firstChar === '[') {
    const view: SessionIndexFoldState = {
      byId: new Map(parseSessionIndex(fromStart).map((entry) => [entry.sessionId, entry])),
      resetAt: latestSessionResetTime(fromStart),
    };
    next = { ...st, mode: 'legacy', parsedUpTo: st.size, state: view, view };
  } else if (fromStart !== null && firstChar === undefined) {
    next = { ...st, mode: 'blank', parsedUpTo: 0, state, view: state };
  } else {
    const lastNewline = bytes.lastIndexOf(0x0a);
    const complete = lastNewline === -1 ? 0 : lastNewline + 1;
    if (complete > 0) {
      for (const line of bytes.toString('utf8', 0, complete).split('\n')) applySessionIndexLine(state, line);
    }
    let view = state;
    if (complete < bytes.length) {
      view = cloneSessionIndexState(state);
      applySessionIndexLine(view, bytes.toString('utf8', complete));
    }
    next = { ...st, mode: 'lines', parsedUpTo: from + complete, state, view };
  }
  sessionIndexCache.delete(path);
  sessionIndexCache.set(path, next);
  if (sessionIndexCache.size > SESSION_INDEX_CACHE_MAX) {
    const oldest = sessionIndexCache.keys().next().value;
    if (oldest !== undefined) sessionIndexCache.delete(oldest);
  }
  return next;
}

function sessionIndexResult(cached: CachedSessionIndex): SessionIndexFileResult {
  return {
    entries: [...cached.view.byId.values()].map((entry) => ({ ...entry })),
    exists: true,
    resetAt: cached.view.resetAt,
  };
}

const MISSING_SESSION_INDEX: Readonly<SessionIndexFileResult> = { entries: [], exists: false, resetAt: null };

/**
 * `parseSessionIndex` and `latestSessionResetTime` of the whole `sessions.json`
 * at `path`, parsing only the bytes appended since the last call (same inode,
 * file not shrunk). Any stat/open/read failure reads as a missing index and
 * drops the cached state. Never writes the file.
 */
export async function readSessionIndexFile(path: string): Promise<SessionIndexFileResult> {
  try {
    const st = await stat(path);
    const plan = planSessionIndexRead(path, st);
    if ('hit' in plan) return sessionIndexResult(plan.hit);
    const length = Math.max(0, st.size - plan.from);
    const bytes = Buffer.alloc(length);
    let filled = 0;
    if (length > 0) {
      const fh = await open(path, 'r');
      try {
        while (filled < length) {
          const { bytesRead } = await fh.read(bytes, filled, length - filled, plan.from + filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
      } finally {
        await fh.close();
      }
    }
    const readStat = { ino: st.ino, size: plan.from + filled, mtimeMs: st.mtimeMs };
    return sessionIndexResult(completeSessionIndexRead(path, readStat, plan.from, plan.state, bytes.subarray(0, filled)));
  } catch {
    sessionIndexCache.delete(path);
    return { ...MISSING_SESSION_INDEX, entries: [] };
  }
}

export function __resetSessionIndexCacheForTests(): void {
  sessionIndexCache.clear();
}

/**
 * The agent's session entries. Sync for `getSessionPath`; parses only the
 * bytes appended since the last read of the file, on the same fold as
 * `readSessionIndexFile` (PAN-5812). A missing or unreadable file reads as [].
 */
export function readSessionIndex(agentId: string): SessionIndexEntry[] {
  const file = join(getOverdeckHome(), 'agents', agentId, 'sessions.json');
  try {
    const st = statSync(file);
    const plan = planSessionIndexRead(file, st);
    if ('hit' in plan) return sessionIndexResult(plan.hit).entries;
    const length = Math.max(0, st.size - plan.from);
    const bytes = Buffer.alloc(length);
    let filled = 0;
    if (length > 0) {
      const fd = openSync(file, 'r');
      try {
        while (filled < length) {
          const bytesRead = readSync(fd, bytes, filled, length - filled, plan.from + filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
      } finally {
        closeSync(fd);
      }
    }
    const readStat = { ino: st.ino, size: plan.from + filled, mtimeMs: st.mtimeMs };
    return sessionIndexResult(completeSessionIndexRead(file, readStat, plan.from, plan.state, bytes.subarray(0, filled))).entries;
  } catch {
    sessionIndexCache.delete(file);
    return [];
  }
}

export function readSessionIndexWithLegacy(agentId: string): SessionIndexEntry[] {
  const file = join(getOverdeckHome(), 'agents', agentId, 'sessions.json');
  if (existsSync(file)) return readSessionIndex(agentId);
  let sessionId: string | null;
  try {
    sessionId = readFileSync(join(getOverdeckHome(), 'agents', agentId, 'session.id'), 'utf8').trim() || null; // legacy read-only fallback
  } catch {
    sessionId = null;
  }
  return sessionId ? [{ sessionId, at: '', source: 'legacy-pointer' }] : [];
}

export function readLatestIndexedSessionId(agentId: string): string | null {
  return readSessionIndexWithLegacy(agentId).at(-1)?.sessionId ?? null;
}

type SessionEntryMetadata = { harness?: string; model?: string; path?: string; effort?: EffortLevel };

/**
 * Append one session to the agent's append-only index. Sync: its callers are
 * the synchronous launch and capture paths (launcher session pinning, hooks).
 * Dashboard-server request paths use `appendSessionIdToHistoryAsync`.
 */
export function appendSessionIdToHistory(
  agentId: string,
  sessionId: string,
  source = 'observed',
  metadata: SessionEntryMetadata = {},
): void {
  sessionId = sessionId.trim();
  if (!sessionId) return;
  const dir = join(getOverdeckHome(), 'agents', agentId);
  mkdirSync(dir, { recursive: true });
  let recorded: { harness?: unknown; model?: unknown; effort?: unknown } = {};
  try { recorded = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')); } catch { /* legacy/no state */ }
  appendFileSync(join(dir, 'sessions.json'), sessionIndexLine(sessionId, source, metadata, recorded), { flag: 'a' });
}

/**
 * `appendSessionIdToHistory` for async callers (the external registration
 * door, PAN-3920): the same line into the same append-only file.
 */
export async function appendSessionIdToHistoryAsync(
  agentId: string,
  sessionId: string,
  source = 'observed',
  metadata: SessionEntryMetadata = {},
): Promise<void> {
  sessionId = sessionId.trim();
  if (!sessionId) return;
  const dir = join(getOverdeckHome(), 'agents', agentId);
  await mkdir(dir, { recursive: true });
  let recorded: { harness?: unknown; model?: unknown; effort?: unknown } = {};
  try { recorded = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')); } catch { /* legacy/no state */ }
  await appendFile(join(dir, 'sessions.json'), sessionIndexLine(sessionId, source, metadata, recorded), { flag: 'a' });
}

/** One sessions.json line; harness and model fall back to the agent's recorded state. */
function sessionIndexLine(
  sessionId: string,
  source: string,
  metadata: SessionEntryMetadata,
  recorded: { harness?: unknown; model?: unknown; effort?: unknown },
): string {
  const harness = metadata.harness?.trim()
    || (typeof recorded.harness === 'string' ? recorded.harness.trim() : '')
    || 'unknown';
  const model = metadata.model?.trim()
    || (typeof recorded.model === 'string' ? recorded.model.trim() : '')
    || 'unknown';
  const effort = metadata.effort ?? (isEffortLevel(recorded.effort) ? recorded.effort : undefined);
  const path = metadata.path?.trim();
  const line = `${JSON.stringify({ sessionId, at: new Date().toISOString(), source, harness, model, ...(effort ? { effort } : {}), ...(path ? { path } : {}) })}\n`;
  if (Buffer.byteLength(line) > 4096) throw new Error('sessions.json entry exceeds PIPE_BUF');
  return line;
}

/**
 * Record an explicit reset without truncating concurrent observations, then
 * block compatibility fallbacks until a successful launch clears the marker.
 */
export async function resetSessionIndex(
  agentId: string,
  dir = join(getOverdeckHome(), 'agents', agentId),
): Promise<void> {
  mkdirSync(dir, { recursive: true });
  // A leading newline is intentional: legacy indexes were JSON arrays and did
  // not necessarily end with one. This keeps the reset independently parseable
  // without rewriting or truncating the append-only file.
  const line = `\n${JSON.stringify({ reset: true, at: new Date().toISOString(), source: 'operator-reset' })}\n`;
  appendFileSync(join(dir, 'sessions.json'), line, { flag: 'a' });
  writeFileSync(join(dir, SESSION_RESET_MARKER), '');
}

export function createFreshSessionIdentity(agentId: string, harness: RuntimeName, model?: string, effort?: EffortLevel): string | undefined {
  if (getHarnessBehavior(harness).sessionIdSource !== 'launcher-session-id') return undefined;
  const sessionId = randomUUID();
  appendSessionIdToHistory(agentId, sessionId, 'launcher', { harness, model, ...(effort ? { effort } : {}) });
  const dir = join(getOverdeckHome(), 'agents', agentId);
  logAgentLifecycle(agentId, `session identity allocated: harness=${harness} sessionId=${sessionId} indexPersisted=${existsSync(join(dir, 'sessions.json'))}`);
  return sessionId;
}

/**
 * Launch effort per session for one agent (PAN-4259 D1 rules 2–3): the
 * sessions.json entry's effort, else state.json's effort for the newest
 * indexed session (or any session when the index is empty). Reads both
 * files once; the returned lookup does no I/O.
 */
export function readLaunchEfforts(agentId: string): (sessionId?: string | null) => EffortLevel | undefined {
  const entries = readSessionIndexWithLegacy(agentId);
  const byId = new Map(entries.map((entry) => [entry.sessionId, entry.effort]));
  const newest = entries.at(-1)?.sessionId;
  let stateEffort: EffortLevel | undefined;
  try {
    const raw = JSON.parse(readFileSync(join(getOverdeckHome(), 'agents', agentId, 'state.json'), 'utf8')) as { effort?: unknown };
    if (isEffortLevel(raw.effort)) stateEffort = raw.effort;
  } catch { /* legacy/no state */ }
  return (sessionId) => {
    const indexed = sessionId ? byId.get(sessionId) : undefined;
    if (indexed) return indexed;
    if (entries.length === 0 || (sessionId && sessionId === newest)) return stateEffort;
    return undefined;
  };
}

export function logLauncherSessionPinned(agentId: string, sessionId: string, launcher: string): void {
  logAgentLifecycle(
    agentId,
    `launcher session pinned: sessionId=${sessionId} flag=--session-id launcher=${launcher}`,
  );
}
