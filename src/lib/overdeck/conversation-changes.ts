/**
 * What one conversation changed (PAN-5288 WI-5, PRD §6.8): the
 * `ConversationChanges` that `GET /api/conversations/:name/changes` serves.
 *
 * One full result per conversation (scope `conversation`) holds its commits
 * (conversation-change-commits.ts) and uncommitted edits
 * (conversation-change-uncommitted.ts); scopes `turn` and `uncommitted`
 * filter it. Scope `main` lists today's first-parent commits on `HEAD` with
 * who made them (project-changes.ts).
 *
 * Results are cached for 30 s while the transcript size and mtime and `HEAD`
 * are unchanged (A-D15). A warm read reads `HEAD` from disk and runs no git
 * process (PAN-6185). Every full computation also writes the totals map
 * that backs `changeTotals` on list rows.
 *
 * This module never imports conversation-reads.ts (A-D2): callers pass
 * {@link ConversationChangesDependencies}, which keeps the list service free
 * of an import cycle and lets tests inject parse results.
 */
import { stat } from 'node:fs/promises';

import type {
  ChangeCommit,
  ChangeScope,
  ConversationChangeTotals,
  ConversationChanges,
  UncommittedFile,
} from '@overdeck/contracts';

import { pendingTurnEnd, turnSnapshotGeneration } from '../conversations/turn-snapshots.js';
import { listCommitFilesBatch } from '../git/attributed-commits.js';
import { readGitRemoteState } from '../git/git-dir-fs.js';
import { localDayStartIso } from '../costs/request-digest.js';
import { listProjectsAsync } from '../projects.js';
import { listConversationCommits, listLocalShas } from './conversation-change-commits.js';
import { readRepoHeadFast, readRepoState } from './conversation-change-repo-state.js';
import { listUncommittedFiles } from './conversation-change-uncommitted.js';
import { conversationTurnEvidence } from './conversation-turn-evidence.js';
import { messagesInTimeOrder } from './conversation-turn-index.js';
import {
  lookupConversation,
  repoRootForDir,
  type ConversationDiffParseResult,
} from './conversation-diffs.js';
import type { LegacyConversation as Conversation } from './conversations.js';
import { byForAttribution, listBranchCommits } from './project-changes.js';

export interface ConversationChangesDependencies {
  resolveSessionFile(conv: Conversation): Promise<string | null>;
  getCachedMessages(sessionFile: string, isSpecialist: boolean): Promise<ConversationDiffParseResult>;
  peekCachedMessages(sessionFile: string): ConversationDiffParseResult | null;
  /** Candidates for otherConversations; defaults to listConversations() in production. */
  listConversations(): Conversation[];
  /** Injectable clock for tests; production passes Date.now. */
  now(): number;
}

type ChangesResult = { status: number; body: ConversationChanges | { error: string } };

const SCOPES: ReadonlySet<string> = new Set<ChangeScope>(['conversation', 'turn', 'uncommitted', 'main']);
const CACHE_MAX = 256;
const CACHE_TTL_MS = 30_000;
const SINCE_MARGIN_MS = 10 * 60_000;
const OTHERS_MAX = 50;
const OTHERS_ENDED_WINDOW_MS = 7 * 24 * 60 * 60_000;
const MAIN_MAX_COMMITS = 200;
const TURN_PREFIX = 'conv-turn-';

interface CacheEntry {
  size: number;
  mtimeMs: number;
  head: string;
  snapshots: number;
  /** Remote refs and config when this was computed (a push or fetch changes it); null when unreadable. */
  remoteStamp: string | null;
  at: number;
  body: ConversationChanges;
  /** Full shas tied to the conversation only by tool output (scope `main` needs them). */
  toolOutputOnly: Set<string>;
  /** Assistant message ids in time order, for the default turn. */
  turnOrder: string[];
}

const cache = new Map<string, CacheEntry>();
const totalsMap = new Map<string, { totals: ConversationChangeTotals; at: number }>();

function remember(key: string, entry: CacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function underPath(path: string, root: string): boolean {
  const base = root.replace(/\/+$/, '');
  return path === base || path.startsWith(`${base}/`);
}

/** The tree root a conversation belongs to, from what the server knows (A-D10). */
export function rootIdForConversationRow(
  conv: Pick<Conversation, 'origin' | 'issueId' | 'workspaceId' | 'cwd'>,
  projects: Array<{ key: string; config: { path: string } }>,
): string | null {
  if (conv.origin === 'vault') return null;
  if (conv.issueId) return `issue:${conv.issueId.toUpperCase()}`;
  if (conv.workspaceId) return null;
  const project = [...projects]
    .sort((a, b) => b.config.path.length - a.config.path.length)
    .find((p) => underPath(conv.cwd, p.config.path));
  if (!project) return null;
  const workspaces = `${project.config.path.replace(/\/+$/, '')}/workspaces`;
  if (underPath(conv.cwd, workspaces)) {
    const dir = conv.cwd.slice(workspaces.length + 1).split('/')[0] ?? '';
    return dir.startsWith('feature-') && dir.length > 'feature-'.length
      ? `issue:${dir.slice('feature-'.length).toUpperCase()}`
      : null;
  }
  return `project:${project.key}`;
}

function totalsOf(commits: ChangeCommit[], uncommitted: UncommittedFile[]): ConversationChanges['totals'] {
  const paths = new Set<string>();
  let additions = 0;
  let deletions = 0;
  for (const file of [...commits.flatMap((c) => c.files), ...uncommitted]) {
    paths.add(file.path);
    additions += file.additions;
    deletions += file.deletions;
  }
  return {
    files: paths.size,
    additions,
    deletions,
    commitsPushed: commits.filter((c) => c.pushed).length,
    commitsLocal: commits.filter((c) => !c.pushed).length,
    uncommittedFiles: uncommitted.length,
  };
}

/** A-D3: 10 minutes before the earliest of the row's start and the transcript's first record. */
function sinceFor(conv: Conversation, parsed: ConversationDiffParseResult | null): string {
  let earliest = Date.parse(conv.createdAt);
  for (const item of [...(parsed?.messages ?? []), ...(parsed?.workLog ?? [])]) {
    const ms = Date.parse(item.createdAt);
    if (Number.isFinite(ms) && (!Number.isFinite(earliest) || ms < earliest)) earliest = ms;
  }
  return new Date((Number.isFinite(earliest) ? earliest : 0) - SINCE_MARGIN_MS).toISOString();
}

export function otherConversationParses(conv: Conversation, repoRoot: string, deps: ConversationChangesDependencies) {
  let cached: Promise<Array<{ name: string; title: string; parsed: ConversationDiffParseResult }>> | null = null;
  return (): Promise<Array<{ name: string; title: string; parsed: ConversationDiffParseResult }>> => {
    cached ??= (async () => {
      const now = deps.now();
      const candidates = deps.listConversations()
        .filter((c) => c.name !== conv.name && underPath(c.cwd, repoRoot))
        .filter((c) => c.endedAt === null || now - Date.parse(c.endedAt) <= OTHERS_ENDED_WINDOW_MS)
        .slice(0, OTHERS_MAX);
      const others: Array<{ name: string; title: string; parsed: ConversationDiffParseResult }> = [];
      for (const candidate of candidates) {
        const file = await deps.resolveSessionFile(candidate);
        // Cache only: a cold transcript is never parsed to name another conversation (D-5).
        const parsed = file ? deps.peekCachedMessages(file) : null;
        if (parsed) others.push({ name: candidate.name, title: candidate.title ?? candidate.name, parsed });
      }
      return others;
    })();
    return cached;
  };
}

async function fileStamp(sessionFile: string | null): Promise<{ size: number; mtimeMs: number }> {
  if (!sessionFile) return { size: -1, mtimeMs: -1 };
  try {
    const info = await stat(sessionFile);
    return { size: info.size, mtimeMs: info.mtimeMs };
  } catch {
    return { size: -1, mtimeMs: -1 };
  }
}

async function remoteStampOf(repoRoot: string): Promise<string | null> {
  return (await readGitRemoteState(repoRoot).catch(() => null))?.refStamp ?? null;
}

/**
 * PAN-7159: a background refresh of one row's totals. When the transcript, its turn snapshots, `HEAD` and
 * the remote refs are as they were for the last result, those totals still stand and nothing is computed.
 * The check reads files and runs no git process. An edit by hand that changes none of these shows when
 * the conversation is opened.
 */
async function refreshTotals(name: string, deps: ConversationChangesDependencies): Promise<void> {
  const cached = cache.get(name);
  const known = totalsMap.get(name);
  const conv = cached && known && cached.remoteStamp !== null ? lookupConversation(name) : null;
  if (cached && known && conv && cached.size >= 0) {
    const now = deps.now();
    const stamp = await fileStamp(await deps.resolveSessionFile(conv));
    if (
      stamp.size === cached.size && stamp.mtimeMs === cached.mtimeMs
      && turnSnapshotGeneration(conv.tmuxSession) === cached.snapshots
      && await readRepoHeadFast(cached.body.repoRoot) === cached.head
      && await remoteStampOf(cached.body.repoRoot) === cached.remoteStamp
    ) {
      totalsMap.set(name, { totals: known.totals, at: now });
      return;
    }
  }
  await getConversationChanges(name, { scope: 'conversation' }, deps);
}

async function fullResult(
  conv: Conversation,
  repoRoot: string,
  deps: ConversationChangesDependencies,
): Promise<CacheEntry> {
  await pendingTurnEnd(conv.tmuxSession)?.catch(() => undefined);
  const sessionFile = await deps.resolveSessionFile(conv);
  const stamp = await fileStamp(sessionFile);
  const snapshots = turnSnapshotGeneration(conv.tmuxSession);
  const now = deps.now();
  const cached = cache.get(conv.name);
  const fresh = (entry: CacheEntry | undefined, head: string | null): entry is CacheEntry =>
    entry !== undefined && head !== null && entry.size === stamp.size && entry.mtimeMs === stamp.mtimeMs
      && entry.head === head && entry.snapshots === snapshots && now - entry.at < CACHE_TTL_MS;
  // A warm read answers from the cache with no git process: HEAD is read from disk (PAN-6185).
  if (cached && fresh(cached, await readRepoHeadFast(repoRoot))) return cached;
  // One shared per-repo read (PAN-5812 FR-3), never older than the transcript.
  const state = await readRepoState(repoRoot, { notBefore: stamp.mtimeMs });
  const { head } = state;
  if (fresh(cached, head)) return cached;

  // Read before git, so a push during the computation makes the next check compute again.
  const remoteStamp = await remoteStampOf(repoRoot);
  const parsed = sessionFile && stamp.size >= 0
    ? await deps.getCachedMessages(sessionFile, false).catch(() => null)
    : null;
  const { commits, toolOutputOnly } = await listConversationCommits({
    repoRoot,
    sessionName: conv.tmuxSession,
    since: sinceFor(conv, parsed),
    parsed,
    repoState: state,
  });
  const others = otherConversationParses(conv, repoRoot, deps);
  const turnEvidence = parsed
    ? await conversationTurnEvidence({ repoRoot, cwd: conv.cwd, tmuxSession: conv.tmuxSession, parsed, others: await others() })
    : new Map();
  const uncommitted = parsed
    ? await listUncommittedFiles({ repoRoot, cwd: conv.cwd, parsed, others, repoState: state, turnEvidence })
    : [];
  const body: ConversationChanges = {
    conversation: conv.name,
    repoRoot,
    rootId: rootIdForConversationRow(conv, await listProjectsAsync()),
    branch: state.branch,
    scope: 'conversation',
    uncommitted,
    commits,
    totals: totalsOf(commits, uncommitted),
  };
  const turnOrder = (parsed ? messagesInTimeOrder(parsed.messages) : [])
    .filter((m) => m.role === 'assistant')
    .map((m) => m.id);
  const entry: CacheEntry = { ...stamp, head, snapshots, remoteStamp, at: now, body, toolOutputOnly, turnOrder };
  remember(conv.name, entry);
  const { files, additions, deletions, uncommittedFiles, commitsLocal } = body.totals;
  totalsMap.set(conv.name, { totals: { files, additions, deletions, uncommittedFiles, commitsLocal }, at: now });
  return entry;
}

function turnResult(entry: CacheEntry, requested: string | undefined): ConversationChanges {
  const { body } = entry;
  let turnId = requested?.startsWith(TURN_PREFIX) ? requested.slice(TURN_PREFIX.length) : requested;
  if (!turnId) {
    // Default: the last turn (in transcript order) that has a commit or an uncommitted file.
    const touched = new Set([
      ...body.commits.flatMap((c) => (c.turnId ? [c.turnId] : [])),
      ...body.uncommitted.flatMap((f) => f.turnIds),
    ]);
    const rank = (id: string): number => entry.turnOrder.indexOf(id);
    turnId = [...touched].sort((a, b) => rank(a) - rank(b)).pop();
  }
  const commits = turnId ? body.commits.filter((c) => c.turnId === turnId) : [];
  const uncommitted = turnId ? body.uncommitted.filter((f) => f.turnIds.includes(turnId)) : [];
  return {
    ...body,
    scope: 'turn',
    ...(turnId ? { turnId } : {}),
    commits,
    uncommitted,
    totals: totalsOf(commits, uncommitted),
  };
}

async function mainResult(conv: Conversation, repoRoot: string, entry: CacheEntry, deps: ConversationChangesDependencies): Promise<ConversationChanges> {
  const key = `${conv.name}\0main`;
  const now = deps.now();
  const cached = cache.get(key);
  if (cached && cached.head === entry.head && now - cached.at < CACHE_TTL_MS) return cached.body;

  const own = new Map(entry.body.commits.map((c) => [c.sha, c]));
  const local = await listLocalShas(repoRoot, entry.head);
  const branchCommits = await listBranchCommits(repoRoot, 'HEAD', localDayStartIso(now), MAIN_MAX_COMMITS);
  // Every commit's files from one diff-tree, shared across worktrees (PAN-6185).
  const filesBySha = await listCommitFilesBatch(repoRoot, branchCommits.map((c) => c.sha));
  const commits: ChangeCommit[] = [];
  for (const commit of branchCommits) {
    const toolOutputOnly = entry.toolOutputOnly.has(commit.sha);
    const isThisConversation =
      own.has(commit.sha) ||
      (commit.attribution?.source === 'conversation' && commit.attribution.value === conv.tmuxSession);
    const turnId = own.get(commit.sha)?.turnId;
    commits.push({
      sha: commit.sha,
      shortSha: commit.sha.slice(0, 7),
      subject: commit.subject,
      authoredAt: commit.authoredAt,
      pushed: local.hasUpstream && !local.shas.has(commit.sha),
      attribution: toolOutputOnly ? 'tool-output' : 'trailer',
      files: filesBySha.get(commit.sha) ?? [],
      ...(turnId ? { turnId } : {}),
      by: toolOutputOnly
        ? { kind: 'conversation', id: conv.name, title: conv.title ?? conv.name, isThisConversation: true }
        : { ...byForAttribution(commit.attribution), isThisConversation },
    });
  }
  const body: ConversationChanges = { ...entry.body, scope: 'main', commits, uncommitted: [], totals: totalsOf(commits, []) };
  remember(key, { ...entry, at: now, body });
  return body;
}

/** `GET /api/conversations/:name/changes` (FR-1, FR-4, FR-5). */
export async function getConversationChanges(
  name: string,
  opts: { scope: ChangeScope; turnId?: string },
  deps: ConversationChangesDependencies,
): Promise<ChangesResult> {
  const conv = lookupConversation(name);
  if (!conv) return { status: 404, body: { error: 'Conversation not found' } };
  if (!SCOPES.has(opts.scope)) return { status: 400, body: { error: 'Invalid scope' } };

  const repoRoot = await repoRootForDir(conv.cwd);
  if (!repoRoot) {
    // A-D9: a cwd outside any repository has nothing to report. Zero totals are
    // recorded so list rows stop re-queuing this conversation (A-D16).
    totalsMap.set(conv.name, {
      totals: { files: 0, additions: 0, deletions: 0, uncommittedFiles: 0, commitsLocal: 0 },
      at: deps.now(),
    });
    return {
      status: 200,
      body: {
        conversation: conv.name,
        repoRoot: conv.cwd,
        rootId: rootIdForConversationRow(conv, await listProjectsAsync()),
        branch: null,
        scope: opts.scope,
        uncommitted: [],
        commits: [],
        totals: totalsOf([], []),
      },
    };
  }

  const entry = await fullResult(conv, repoRoot, deps);
  switch (opts.scope) {
    case 'conversation':
      return { status: 200, body: entry.body };
    case 'turn':
      return { status: 200, body: turnResult(entry, opts.turnId) };
    case 'uncommitted': {
      const uncommitted = entry.body.uncommitted;
      return { status: 200, body: { ...entry.body, scope: 'uncommitted', commits: [], totals: totalsOf([], uncommitted) } };
    }
    default:
      return { status: 200, body: await mainResult(conv, repoRoot, entry, deps) };
  }
}

/** The latest totals computed for `name`, or null; never computes (A-D16). */
export function getChangeTotals(name: string): { totals: ConversationChangeTotals; at: number } | null {
  return totalsMap.get(name) ?? null;
}

// ─── changeTotals on list rows (WI-7, A-D16) ──────────────────────────────────

const ACTIVE_WINDOW_MS = 24 * 60 * 60_000;
/** PAN-6483: refresh cadence for ended, not-live and idle nested rows idle for at least this long. */
const IDLE_TOTALS_TTL_MS = 5 * 60_000;
const BACKGROUND_MAX_RUNNING = 2;
const BACKGROUND_MAX_SCHEDULED_PER_CALL = 20;

const backgroundQueue: Array<{ name: string; compute: (name: string) => Promise<unknown> }> = [];
const backgroundPending = new Set<string>();
let backgroundRunning = 0;
let idleWaiters: Array<() => void> = [];

function pumpBackground(): void {
  while (backgroundRunning < BACKGROUND_MAX_RUNNING && backgroundQueue.length > 0) {
    const job = backgroundQueue.shift()!;
    backgroundRunning++;
    let run: Promise<unknown>;
    try {
      run = job.compute(job.name);
    } catch (error) {
      run = Promise.reject(error);
    }
    void run
      .catch((error: unknown) => {
        console.warn(`[conversation-changes] background totals for ${job.name} failed:`, error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        backgroundRunning--;
        backgroundPending.delete(job.name);
        pumpBackground();
        if (backgroundRunning === 0 && backgroundQueue.length === 0) {
          const waiters = idleWaiters;
          idleWaiters = [];
          for (const resolve of waiters) resolve();
        }
      });
  }
}

function activityMs(row: { lastActivityAt?: unknown; lastAttachedAt?: unknown; createdAt?: unknown }): number {
  for (const value of [row.lastActivityAt, row.lastAttachedAt, row.createdAt]) {
    if (typeof value === 'string' && value !== '') return Date.parse(value);
  }
  return Number.NaN;
}

/** The list-row fields stampChangeTotals reads. */
interface StampableRow {
  name: string;
  origin?: unknown;
  lastActivityAt?: unknown;
  lastAttachedAt?: unknown;
  createdAt?: unknown;
  endedAt?: unknown;
  sessionAlive?: unknown;
  isWorking?: unknown;
  laneKey?: unknown;
  parentConversationName?: unknown;
}

/**
 * How old a row's totals may get before a background refresh (PAN-6483). A row
 * idle for at least 5 min refreshes every 5 min when it has ended, its session
 * is not alive, or it is a nested lane or child conversation that is not
 * working; every other row refreshes every 30 s.
 */
function totalsRefreshTtlMs(row: StampableRow, idleForMs: number): number {
  if (idleForMs < IDLE_TOTALS_TTL_MS) return CACHE_TTL_MS;
  const nonEmpty = (v: unknown) => typeof v === 'string' && v !== '';
  const nested = nonEmpty(row.laneKey) || nonEmpty(row.parentConversationName);
  if (nonEmpty(row.endedAt) || row.sessionAlive === false || (nested && row.isWorking !== true)) return IDLE_TOTALS_TTL_MS;
  return CACHE_TTL_MS;
}

/**
 * Copies of `rows` with `changeTotals` from the totals map for rows active
 * in the last 24 h. Never computes in the caller's path: rows whose entry is
 * missing, or older than its refresh window (30 s, or 5 min for long-idle
 * ended, not-live and idle nested rows, PAN-6483), are queued for a background
 * refresh, which computes only when the conversation changed (PAN-7159; at most 2 running, at most 20 queued per call, deduplicated by
 * name). Input rows are never mutated, and Session Vault copies are skipped.
 */
export function stampChangeTotals<T extends StampableRow>(
  rows: readonly T[],
  deps: ConversationChangesDependencies,
  compute: (name: string) => Promise<unknown> = (name) => refreshTotals(name, deps),
): Array<T & { changeTotals?: ConversationChangeTotals }> {
  const now = deps.now();
  let scheduled = 0;
  const stamped = rows.map((row): T & { changeTotals?: ConversationChangeTotals } => {
    if (row.origin === 'vault') return row;
    const activity = activityMs(row);
    if (!Number.isFinite(activity) || now - activity > ACTIVE_WINDOW_MS) return row;
    const entry = totalsMap.get(row.name);
    if ((!entry || now - entry.at >= totalsRefreshTtlMs(row, now - activity)) && !backgroundPending.has(row.name) && scheduled < BACKGROUND_MAX_SCHEDULED_PER_CALL) {
      backgroundPending.add(row.name);
      backgroundQueue.push({ name: row.name, compute });
      scheduled++;
    }
    return entry ? { ...row, changeTotals: entry.totals } : row;
  });
  if (scheduled > 0) pumpBackground();
  return stamped;
}

/** Resolves when no background totals computation is queued or running. */
export function whenChangeTotalsIdle(): Promise<void> {
  if (backgroundRunning === 0 && backgroundQueue.length === 0) return Promise.resolve();
  return new Promise((resolve) => idleWaiters.push(resolve));
}

/** Seeds the totals map for one row, as a finished computation would. */
export function __setChangeTotalsForTests(name: string, totals: ConversationChangeTotals, at: number): void {
  totalsMap.set(name, { totals, at });
}

export function resetConversationChangesCachesForTests(): void {
  cache.clear();
  totalsMap.clear();
}
