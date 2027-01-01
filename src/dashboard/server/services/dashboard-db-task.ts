import { parseMuseConversationMessages } from './muse-conversation-parser.js';
import { parsePrimeAgentConversationMessages } from './prime-agent-conversation-parser.js';
import { randomUUID } from 'node:crypto';
import type { Worker } from 'node:worker_threads';
import { spawnModuleWorker } from '../../../lib/module-worker.js';
import {
  aggregateDiscoveredSessionCost,
  aggregateDiscoveredSessionCostBy,
  countDiscoveredSessions,
  findDiscoveredSessions,
  getDiscoveredSessionById,
  getDiscoveredStats,
} from '../../../lib/overdeck/discovered-sessions.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { getSetting, setSetting } from '../../../lib/overdeck/control-settings.js';
import type { ConversationFilter } from '../../../lib/overdeck/discovered-sessions.js';
import { getSessionsFeedFacets, listSessionsFeed } from '../../../lib/overdeck/sessions-feed.js';
import type { SessionsFeedFilter } from '../../../lib/overdeck/sessions-feed.js';
import { searchSessions } from '../../../lib/conversations/search.js';
import type { SearchQuery } from '../../../lib/conversations/search.js';
import { discoverScanFiles, scan } from '../../../lib/conversations/scanner.js';
import type { ScanOptions } from '../../../lib/conversations/scanner.js';
import { enrichSessions, CostThresholdError } from '../../../lib/conversations/enrichment/index.js';
import type { EnrichOptions } from '../../../lib/conversations/enrichment/index.js';
import { embedSessions } from '../../../lib/conversations/embeddings/index.js';
import type { EmbedSessionsOptions } from '../../../lib/conversations/embeddings/index.js';
import { collectCodexCostEvents } from '../../../lib/overdeck/cost.js';
import { collectOhmypiCostEvents } from '../../../lib/costs/ohmypi-collector.js';
import { collectPiCostEvents } from '../../../lib/costs/reconciler.js';
import { parseAcpConversationMessages } from './acp-conversation-parser.js';
import { parseCodexConversationMessages } from './codex-conversation-parser.js';
import { parseKimiConversationMessages } from './kimi-conversation-parser.js';
import { parseOhmypiConversationMessages } from './ohmypi-conversation-parser.js';
import { parsePiConversationMessages } from './pi-conversation-parser.js';
import { readCachedClaudeTranscript } from './conversation/claude-transcript-reader.js';
import { parseEntireConversation } from './conversation-service.js';
import type { ParseResult } from './conversation-service.js';

export type DashboardDbOperation =
  | 'getAgentCostStats'
  | 'getCostsByIssueSnapshot'
  | 'getConversationSearchStats'
  | 'getConversationLedgerCosts'
  | 'getDiscoveredStats'
  | 'listDiscoveredSessions'
  | 'listSessionsFeed'
  | 'getSessionsFeedFacets'
  | 'getDiscoveredSessionById'
  | 'aggregateDiscoveredSessionCost'
  | 'aggregateDiscoveredSessionCostBy'
  | 'searchSessions'
  | 'searchSessionsSemantic'
  | 'scanConversations'
  | 'discoverConversationFiles'
  | 'enrichSessions'
  | 'embedSessions'
  | 'getConversationByName'
  | 'getSetting'
  | 'setSetting'
  | 'getArtifactBySlug'
  | 'listArtifactsForWorkspaceOrIssue'
  | 'unshareArtifactBySlug'
  | 'parseTranscriptSnapshot'
  | 'costReconcileSweep'
  | 'reclassifyUnknownCostEvents'
  | 'searchConversationBm25'
  | 'searchConversationVector'
  | 'filterLiveConversationSessions'
  | 'upgradeConversationSearchIndex'
  | 'indexConversationFile'
  | 'pruneConversationSearchSessions'
  | 'removeConversationSearchFile'
  | 'listDeliveryCostRows'
  | 'ensureCostIssueDayRollup'
  | 'readTranscriptActivity'
  | 'readTokenRateRows'
  | 'readRoleContext'
  | 'rebuildUsageLedger'
  | 'transcriptOutline'
  | 'conversationQuestions';

/** Payload of `costReconcileSweep`. `claude-correction` (PAN-7459), `claude-makeup` (PAN-7830) and `claude-double-count` (PAN-7841) write to both cost stores in the worker itself. */
export type CostReconcileSweep =
  | { source: 'codex' | 'pi' | 'ohmypi'; maxEvents?: number; maxVerdicts?: number; agentIds?: string[] }
  | { source: 'claude-correction'; maxMs: number }
  | { source: 'claude-makeup'; maxMs: number }
  | { source: 'claude-double-count'; maxMs: number };

type ProgressHandler = (progress: unknown) => void | Promise<void>;
export type WorkerLane =
  | 'read' | 'long' | 'semantic' | 'parse' | 'poll' | 'conversation-text' | 'conversation-vector' | 'conversation-index' | 'usage-ledger';

type TranscriptParserName = 'pi' | 'ohmypi' | 'codex' | 'acp' | 'kimi' | 'muse' | 'prime-agent' | 'claude-initial' | 'claude-window';
type TranscriptParser = (sessionFile: string) => Promise<ParseResult>;

const transcriptParsers: Record<TranscriptParserName, TranscriptParser> = {
  pi: parsePiConversationMessages,
  ohmypi: parseOhmypiConversationMessages,
  codex: parseCodexConversationMessages,
  acp: parseAcpConversationMessages,
  kimi: parseKimiConversationMessages,
  muse: parseMuseConversationMessages,
  'prime-agent': parsePrimeAgentConversationMessages,
  // The whole transcript, for a shared session's history; every other view reads 'claude-window'.
  'claude-initial': sessionFile => parseEntireConversation(sessionFile, { flushPendingToolUse: false }),
  'claude-window': readCachedClaudeTranscript,
};

interface PendingJob {
  lane: WorkerLane;
  operation: DashboardDbOperation;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  progressListeners: Set<ProgressHandler>;
  progressChain: Promise<void>;
  timeout: NodeJS.Timeout | null;
  enqueuedAt: number;
}

interface SharedJob {
  lane: WorkerLane;
  promise: Promise<unknown>;
  progressListeners: Set<ProgressHandler>;
}

interface WorkerResponse {
  id: string;
  ok?: boolean;
  result?: unknown;
  progress?: unknown;
  progressSeq?: number;
  startedAt?: number;
  finishedAt?: number;
  bytes?: number;
  error?: {
    name?: string;
    message?: string;
    stack?: string;
    estimatedCost?: number;
    threshold?: number;
    sessionCount?: number;
    code?: string;
  };
}

const MAX_PENDING_JOBS = 32;
/** PAN-6437: a lane's worker exits after this long with nothing outstanding. */
export const IDLE_WORKER_TTL_MS = 5 * 60_000;
/** A retired worker that has not exited this long after the shutdown message is terminated. */
const SHUTDOWN_GRACE_MS = 2_000;
const SEMANTIC_SEARCH_TIMEOUT_MS = Number.parseInt(process.env['OVERDECK_SEMANTIC_SEARCH_TIMEOUT_MS'] ?? '15000', 10);
const COALESCED_OPERATIONS = new Set<DashboardDbOperation>([
  'getAgentCostStats',
  'getCostsByIssueSnapshot',
  'getConversationSearchStats',
  'getConversationLedgerCosts',
  'scanConversations',
  'discoverConversationFiles',
  'enrichSessions',
  'embedSessions',
  'searchSessionsSemantic',
  'parseTranscriptSnapshot',
  'reclassifyUnknownCostEvents',
  // PAN-7371: the first fill groups the whole cost history; coalesced, so it runs on `long`.
  'ensureCostIssueDayRollup',
]);

const workers: Record<WorkerLane, Worker | null> = {
  read: null,
  long: null,
  semantic: null,
  parse: null,
  poll: null,
  'conversation-text': null,
  'conversation-vector': null,
  'conversation-index': null,
  'usage-ledger': null,
};
const pending = new Map<string, PendingJob>();
const sharedJobs = new Map<string, SharedJob>();
let latestSemanticJobId: string | null = null;

/**
 * PAN-5447 serial lanes. The worker starts a synchronous job inside its
 * `message` handler, so nothing posted later can cancel a job it already
 * holds. For these lanes the main thread posts one job at a time and keeps the
 * rest in a FIFO, so an aborted waiter is dropped before the worker sees it.
 * The in-flight job always runs to completion; its result is discarded if its
 * caller aborted. The worker is never terminated to cancel (node:sqlite cannot
 * interrupt a running query, and a replacement would reopen the DB).
 */
const SERIAL_LANES: ReadonlySet<WorkerLane> = new Set<WorkerLane>(['conversation-text', 'conversation-vector', 'conversation-index']);
/** lane → id of the job posted to that lane's worker and not yet answered. */
const laneInFlight = new Map<WorkerLane, string>();
const laneWaiters = new Map<WorkerLane, Array<{ id: string; post: () => void }>>();
let forceWorkerPath = false;
/**
 * PAN-6437 idle reap. lane → jobs posted to the lane's current worker and not
 * yet answered. Unlike `pending`, it still counts a job whose caller aborted,
 * because the worker is still running it.
 */
const outstanding = new Map<WorkerLane, number>();
const idleTimers = new Map<WorkerLane, ReturnType<typeof setTimeout>>();
/** PAN-6461: resolvers waiting for a lane to have no accepted and no queued job. */
const laneIdleWaiters = new Map<WorkerLane, Array<() => void>>();

function laneHasWork(lane: WorkerLane): boolean {
  return (outstanding.get(lane) ?? 0) > 0 || (laneWaiters.get(lane)?.length ?? 0) > 0;
}

function notifyLaneIdle(lane: WorkerLane): void {
  if (laneHasWork(lane)) return;
  const waiters = laneIdleWaiters.get(lane);
  if (!waiters) return;
  laneIdleWaiters.delete(lane);
  for (const resolve of waiters) resolve();
}

/**
 * PAN-6461: resolve once every job the lane's worker accepted (including one
 * whose caller aborted) has been answered and no waiter is queued. Resolves at
 * once on an idle lane, and when the lane's worker errors, exits or is terminated.
 */
export function waitForDashboardDbLaneIdle(lane: WorkerLane): Promise<void> {
  if (!laneHasWork(lane)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const waiters = laneIdleWaiters.get(lane) ?? [];
    waiters.push(resolve);
    laneIdleWaiters.set(lane, waiters);
  });
}

export function formatSlowJobLine(input: {
  op: DashboardDbOperation;
  lane: WorkerLane;
  waitMs: number;
  runMs: number;
  depth: number;
  bytes?: number;
}): string | null {
  if (input.waitMs <= 1_000 && input.runMs <= 1_000) return null;
  const bytes = input.bytes === undefined ? '' : ` bytes=${input.bytes}`;
  return `[db-jobs] slow: op=${input.op} lane=${input.lane} waitMs=${input.waitMs} runMs=${input.runMs} depth=${input.depth}${bytes}`;
}

// The dashboard runs from dist only: the server bundle and `dashboard-db-worker.js`
// are sibling entries of `dist/dashboard/` (src/dashboard/server/tsdown.config.ts).
// Resolve from the dist root so the worker is found wherever the bundler puts the
// chunk that contains this module. Same pattern as `memoryFtsWorkerUrl` (fts-db.ts).
function workerScriptUrl(moduleUrl = import.meta.url): URL {
  if (moduleUrl.endsWith('.ts')) return new URL('./dashboard-db-worker.ts', moduleUrl);

  const distMarker = '/dist/';
  const distIndex = moduleUrl.lastIndexOf(distMarker);
  if (distIndex !== -1) {
    return new URL('dashboard/dashboard-db-worker.js', moduleUrl.slice(0, distIndex + distMarker.length));
  }

  return new URL('./dashboard-db-worker.js', moduleUrl);
}

// Workers are never unref()'d, so a test that boots a real one must terminate it.
async function terminateWorkers(): Promise<void> {
  for (const lane of Object.keys(workers) as WorkerLane[]) {
    const worker = workers[lane];
    workers[lane] = null;
    laneInFlight.delete(lane);
    laneWaiters.delete(lane);
    clearIdleReap(lane);
    if (worker) await worker.terminate();
  }
  outstanding.clear();
  for (const lane of Object.keys(workers) as WorkerLane[]) notifyLaneIdle(lane);
}

function clearIdleReap(lane: WorkerLane): void {
  const timer = idleTimers.get(lane);
  if (timer) clearTimeout(timer);
  idleTimers.delete(lane);
}

function laneIsIdle(lane: WorkerLane): boolean {
  return workers[lane] !== null && (outstanding.get(lane) ?? 0) === 0 && !laneWaiters.get(lane)?.length;
}

/** Arm the lane's idle timer once its worker has nothing outstanding and no waiters. */
function scheduleIdleReap(lane: WorkerLane): void {
  if (!laneIsIdle(lane)) return;
  clearIdleReap(lane);
  const timer = setTimeout(() => reapIdleWorker(lane), IDLE_WORKER_TTL_MS);
  timer.unref?.();
  idleTimers.set(lane, timer);
}

/**
 * Retire the lane's worker: ask it to close its DB handles and exit, and
 * terminate it if it has not exited after SHUTDOWN_GRACE_MS. The next job on
 * the lane spawns a new worker.
 */
function reapIdleWorker(lane: WorkerLane): void {
  idleTimers.delete(lane);
  if (!laneIsIdle(lane)) return;
  const worker = workers[lane]!;
  workers[lane] = null;
  outstanding.delete(lane);
  laneInFlight.delete(lane);
  worker.postMessage({ control: 'shutdown' });
  const kill = setTimeout(() => { void worker.terminate(); }, SHUTDOWN_GRACE_MS);
  kill.unref?.();
  worker.once('exit', () => clearTimeout(kill));
}

export const __testInternals = {
  workerScriptUrl,
  terminateWorkers,
  /** Skip the Vitest inline branch so a test can drive the worker path against a mocked worker. */
  forceWorkerPath(enabled: boolean): void {
    forceWorkerPath = enabled;
  },
};

function postNextWaiter(lane: WorkerLane): void {
  const waiters = laneWaiters.get(lane);
  while (waiters && waiters.length > 0) {
    const next = waiters.shift()!;
    if (pending.has(next.id)) {
      next.post();
      return;
    }
  }
}

function failPendingForLane(lane: WorkerLane, err: Error): void {
  for (const [id, job] of pending.entries()) {
    if (job.lane !== lane) continue;
    if (job.timeout) clearTimeout(job.timeout);
    job.reject(err);
    pending.delete(id);
  }
  for (const [key, job] of sharedJobs.entries()) {
    if (job.lane === lane) sharedJobs.delete(key);
  }
  laneInFlight.delete(lane);
  laneWaiters.delete(lane);
  clearIdleReap(lane);
  if (lane === 'semantic') latestSemanticJobId = null;
}

function stableStringify(value: unknown): string {
  if (value == null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => typeof v !== 'function' && v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

function coalescingKey(operation: DashboardDbOperation, payload: unknown): string | null {
  if (!COALESCED_OPERATIONS.has(operation)) return null;
  return `${operation}:${stableStringify(payload)}`;
}

export function workerLane(operation: DashboardDbOperation): WorkerLane {
  if (isPollingSnapshot(operation)) return 'poll';
  if (operation === 'searchSessionsSemantic') return 'semantic';
  // PAN-7161: one outline step reads at most as much as one bounded parse.
  if (operation === 'parseTranscriptSnapshot' || operation === 'transcriptOutline' || operation === 'conversationQuestions') return 'parse';
  // PAN-6436: the UNKNOWN cost backfill writes in one BEGIN IMMEDIATE; keep it off the main thread.
  if (operation === 'costReconcileSweep' || operation === 'reclassifyUnknownCostEvents') return 'long';
  // PAN-7176: every line of the cost archive, 5 to 6 s. The cost pages wait for it, so it never queues behind a scan of `long`.
  if (operation === 'rebuildUsageLedger') return 'usage-ledger';
  // PAN-7338: reads whole transcripts, for the background timeline of a merge.
  if (operation === 'readTranscriptActivity') return 'long';
  // PAN-5850: index-upgrade batches are bulk scans; keep them off the search lanes.
  if (operation === 'upgradeConversationSearchIndex') return 'long';
  // PAN-5447: palette chunk search. The vector scan cannot be stopped once
  // started, so it gets its own lane and never delays the next query's BM25.
  if (operation === 'searchConversationVector') return 'conversation-vector';
  if (operation === 'searchConversationBm25' || operation === 'filterLiveConversationSessions') return 'conversation-text';
  // PAN-6437: the conversation-search watcher's embeddings writes. An index job
  // waits on embedding API calls, so it gets its own serial lane, off `long`.
  if (operation === 'indexConversationFile' || operation === 'pruneConversationSearchSessions' || operation === 'removeConversationSearchFile') {
    return 'conversation-index';
  }
  return COALESCED_OPERATIONS.has(operation) ? 'long' : 'read';
}

function cancelOlderSemanticSearches(): void {
  if (!latestSemanticJobId && !workers.semantic) return;
  failPendingForLane('semantic', new Error('Superseded by a newer semantic search'));
  void workers.semantic?.terminate();
  workers.semantic = null;
}

function aggregateDiscoveredSessionCostByPayload(payload: unknown) {
  if (typeof payload === 'string') {
    return aggregateDiscoveredSessionCostBy(payload as 'workspace' | 'model' | 'day' | 'month');
  }
  const input = payload as { groupBy?: 'workspace' | 'model' | 'day' | 'month'; filter?: ConversationFilter } | undefined;
  return aggregateDiscoveredSessionCostBy(input?.groupBy ?? 'workspace', input?.filter ?? {});
}

function getWorker(lane: WorkerLane): Worker {
  const existing = workers[lane];
  if (existing) return existing;

  const worker = spawnModuleWorker(workerScriptUrl());
  workers[lane] = worker;
  outstanding.set(lane, 0);

  worker.on('message', (message: WorkerResponse) => {
    // A retired or replaced worker's answers never touch the lane's current
    // bookkeeping (PAN-6437).
    if (message.progress === undefined && workers[lane] === worker) {
      outstanding.set(lane, Math.max(0, (outstanding.get(lane) ?? 0) - 1));
      // A serial lane frees up when the worker answers, even for a job whose
      // caller aborted (and is therefore no longer pending).
      if (laneInFlight.get(lane) === message.id) {
        laneInFlight.delete(lane);
        postNextWaiter(lane);
      }
      scheduleIdleReap(lane);
      notifyLaneIdle(lane);
    }
    const job = pending.get(message.id);
    if (!job) return;

    if (message.progress !== undefined) {
      job.progressChain = job.progressChain.then(async () => {
        for (const listener of job.progressListeners) {
          await listener(message.progress);
        }
      }).finally(() => {
        worker.postMessage({ id: message.id, ack: message.progressSeq });
      });
      return;
    }

    pending.delete(message.id);
    if (job.timeout) clearTimeout(job.timeout);
    if (job.lane === 'semantic' && latestSemanticJobId === message.id) latestSemanticJobId = null;
    if (message.startedAt !== undefined && message.finishedAt !== undefined) {
      const line = formatSlowJobLine({
        op: job.operation,
        lane: job.lane,
        waitMs: message.startedAt - job.enqueuedAt,
        runMs: message.finishedAt - message.startedAt,
        depth: [...pending.values()].filter(pendingJob => pendingJob.lane === job.lane).length,
        bytes: message.bytes,
      });
      if (line) console.warn(line);
    }

    if (message.ok) {
      job.progressChain.then(() => job.resolve(message.result), job.reject);
      return;
    }

    const err = message.error?.name === 'CostThresholdError'
      ? new CostThresholdError(
        message.error.estimatedCost ?? 0,
        message.error.threshold ?? 0,
        message.error.sessionCount ?? 0,
      )
      : new Error(message.error?.message ?? 'Dashboard database worker failed');
    err.name = message.error?.name ?? 'DashboardDatabaseWorkerError';
    err.stack = message.error?.stack;
    if (message.error?.code) (err as NodeJS.ErrnoException).code = message.error.code;
    job.progressChain.then(() => job.reject(err), job.reject);
  });

  // A retired worker (idle-reaped, or replaced after a semantic cancel or
  // timeout) must never fail the jobs of the lane's current worker (PAN-6437).
  worker.on('error', (err) => {
    if (workers[lane] !== worker) return;
    failPendingForLane(lane, err);
    outstanding.delete(lane);
    workers[lane] = null;
    clearIdleReap(lane);
    notifyLaneIdle(lane);
  });

  worker.on('exit', (code) => {
    if (workers[lane] !== worker) return;
    if (code !== 0) failPendingForLane(lane, new Error(`Dashboard database ${lane} worker exited with code ${code}`));
    outstanding.delete(lane);
    laneInFlight.delete(lane);
    laneWaiters.delete(lane);
    workers[lane] = null;
    clearIdleReap(lane);
    notifyLaneIdle(lane);
  });

  return worker;
}

async function executeInline(
  operation: DashboardDbOperation,
  payload: unknown,
  onProgress?: (progress: unknown) => void | Promise<void>,
): Promise<unknown> {
  switch (operation) {
    case 'getDiscoveredStats':
      return getDiscoveredStats();
    case 'listDiscoveredSessions': {
      const filter = payload as ConversationFilter;
      return {
        sessions: findDiscoveredSessions(filter),
        total: countDiscoveredSessions({ ...filter, limit: undefined, offset: undefined }),
      };
    }
    case 'listSessionsFeed':
      return listSessionsFeed(payload as SessionsFeedFilter);
    case 'getSessionsFeedFacets':
      return getSessionsFeedFacets(payload as SessionsFeedFilter);
    case 'getDiscoveredSessionById':
      return getDiscoveredSessionById(payload as number);
    case 'aggregateDiscoveredSessionCost':
      return aggregateDiscoveredSessionCost(payload as ConversationFilter);
    case 'aggregateDiscoveredSessionCostBy':
      return aggregateDiscoveredSessionCostByPayload(payload);
    case 'searchSessions':
    case 'searchSessionsSemantic':
      return searchSessions(payload as SearchQuery);
    case 'scanConversations':
      return scan({ ...(payload as ScanOptions), onProgress });
    case 'discoverConversationFiles':
      return discoverScanFiles(payload as Pick<ScanOptions, 'mode' | 'dirs' | 'watchDirs'>);
    case 'enrichSessions':
      return enrichSessions({ ...(payload as EnrichOptions), onProgress });
    case 'embedSessions':
      return embedSessions({ ...(payload as EmbedSessionsOptions), autoInstall: true, onProgress });
    case 'getConversationByName':
      return getConversationByName(payload as string);
    case 'parseTranscriptSnapshot': {
      const input = payload as { sessionFile: string; parser: string };
      const parser = transcriptParsers[input.parser as TranscriptParserName];
      if (!parser) throw new Error(`Unknown transcript parser: ${input.parser}`);
      return parser(input.sessionFile);
    }
    case 'getSetting':
      return getSetting(payload as string);
    case 'setSetting': {
      const input = payload as { key: string; value: string };
      setSetting(input.key, input.value);
      return null;
    }
    case 'getArtifactBySlug': {
      const { getArtifactBySlugJob } = await import('./artifact-index-jobs.js');
      return getArtifactBySlugJob(payload as string);
    }
    case 'listArtifactsForWorkspaceOrIssue': {
      const { listArtifactsForWorkspaceOrIssueJob } = await import('./artifact-index-jobs.js');
      return listArtifactsForWorkspaceOrIssueJob(payload as string);
    }
    case 'unshareArtifactBySlug': {
      const { unshareArtifactBySlugJob } = await import('./artifact-index-jobs.js');
      return unshareArtifactBySlugJob(payload as string);
    }
    case 'costReconcileSweep': {
      const sweep = payload as CostReconcileSweep;
      if (sweep.source === 'claude-correction') {
        const { correctClaudeCosts } = await import('../../../lib/costs/claude-cost-correction.js');
        return correctClaudeCosts({ maxMs: sweep.maxMs });
      }
      if (sweep.source === 'claude-makeup') {
        const { makeUpClaudeCosts } = await import('../../../lib/costs/claude-cost-makeup.js');
        return makeUpClaudeCosts({ maxMs: sweep.maxMs });
      }
      if (sweep.source === 'claude-double-count') {
        const { correctDoubleCounts } = await import('../../../lib/costs/double-count-correction.js');
        return correctDoubleCounts({ maxMs: sweep.maxMs });
      }
      const options = { maxEvents: sweep.maxEvents, maxVerdicts: sweep.maxVerdicts, agentIds: sweep.agentIds };
      if (sweep.source === 'ohmypi') return collectOhmypiCostEvents({ ...options, onBatch: async batch => onProgress?.(batch) });
      return sweep.source === 'pi'
        ? collectPiCostEvents({ ...options, onBatch: async batch => onProgress?.(batch) })
        : collectCodexCostEvents({ ...options, onBatch: async batch => onProgress?.(batch) });
    }
    case 'reclassifyUnknownCostEvents': {
      const { reclassifyUnknownCostEvents } = await import('../../../lib/costs/attribution.js');
      return reclassifyUnknownCostEvents();
    }
    case 'searchConversationBm25': {
      const { searchConversationBm25Job } = await import('../../../lib/conversation-search/chunk-search-jobs.js');
      return searchConversationBm25Job(payload as Parameters<typeof searchConversationBm25Job>[0]);
    }
    case 'searchConversationVector': {
      const { searchConversationVectorJob } = await import('../../../lib/conversation-search/chunk-search-jobs.js');
      return searchConversationVectorJob(payload as Parameters<typeof searchConversationVectorJob>[0]);
    }
    case 'filterLiveConversationSessions': {
      const { filterLiveConversationSessionsJob } = await import('../../../lib/conversation-search/chunk-search-jobs.js');
      return filterLiveConversationSessionsJob(payload as Parameters<typeof filterLiveConversationSessionsJob>[0]);
    }
    case 'upgradeConversationSearchIndex': {
      const { upgradeConversationSearchIndexJob } = await import('../../../lib/conversation-search/chunk-search-jobs.js');
      return upgradeConversationSearchIndexJob(payload as Parameters<typeof upgradeConversationSearchIndexJob>[0]);
    }
    case 'indexConversationFile': {
      const { indexConversationFileJob } = await import('../../../lib/conversation-search/chunk-search-jobs.js');
      return indexConversationFileJob(payload as Parameters<typeof indexConversationFileJob>[0]);
    }
    case 'pruneConversationSearchSessions': {
      const { pruneConversationSearchSessionsJob } = await import('../../../lib/conversation-search/chunk-search-jobs.js');
      return pruneConversationSearchSessionsJob(payload as Parameters<typeof pruneConversationSearchSessionsJob>[0]);
    }
    case 'removeConversationSearchFile': {
      const { removeConversationSearchFileJob } = await import('../../../lib/conversation-search/chunk-search-jobs.js');
      return removeConversationSearchFileJob(payload as Parameters<typeof removeConversationSearchFileJob>[0]);
    }
    case 'listDeliveryCostRows': {
      const { listDeliveryCostRowsJob } = await import('./delivery-cost-rows-job.js');
      return listDeliveryCostRowsJob(payload as Parameters<typeof listDeliveryCostRowsJob>[0]);
    }
    case 'ensureCostIssueDayRollup': {
      const { ensureCostIssueDayRollup } = await import('../../../lib/overdeck/cost-issue-day-rollup.js');
      const { getOverdeckDatabase } = await import('../../../lib/overdeck/infra.js');
      return ensureCostIssueDayRollup(getOverdeckDatabase());
    }
    case 'readTranscriptActivity': {
      const { readTranscriptActivity } = await import('../../../lib/cloister/transcript-activity.js');
      return readTranscriptActivity(payload as Parameters<typeof readTranscriptActivity>[0]);
    }
    case 'readTokenRateRows': {
      const { readTokenRateRows } = await import('../../../lib/overdeck/token-rate-rows.js');
      return readTokenRateRows(payload as Parameters<typeof readTokenRateRows>[0]);
    }
    case 'readRoleContext': {
      const { readRoleContext } = await import('../../../lib/overdeck/role-context.js');
      return readRoleContext(payload as number);
    }
    case 'rebuildUsageLedger': {
      const { createUsageLedger, usageLedgerKeptFile } = await import('./usage-ledger.js');
      return createUsageLedger({ keptFile: usageLedgerKeptFile() }).catchUp();
    }
    case 'transcriptOutline': {
      const { transcriptOutlineJob } = await import('./conversation/transcript-index.js');
      return transcriptOutlineJob(payload as Parameters<typeof transcriptOutlineJob>[0]);
    }
    case 'conversationQuestions': {
      const { conversationQuestionsJob } = await import('./conversation/questions-job.js');
      return conversationQuestionsJob(payload as Parameters<typeof conversationQuestionsJob>[0]);
    }
  }
}

async function runInline(
  operation: DashboardDbOperation,
  payload: unknown,
  onProgress?: (progress: unknown) => void | Promise<void>,
): Promise<unknown> {
  const startedAt = Date.now();
  let bytes: number | undefined;
  try {
    const result = await executeInline(operation, payload, onProgress);
    if (operation === 'parseTranscriptSnapshot') bytes = (result as ParseResult).byteOffset;
    return result;
  } finally {
    const line = formatSlowJobLine({
      op: operation, lane: workerLane(operation), waitMs: 0,
      runMs: Date.now() - startedAt, depth: 0,
      bytes,
    });
    if (line) console.warn(line);
  }
}

function isPollingSnapshot(operation: DashboardDbOperation): boolean {
  return operation === 'getAgentCostStats' || operation === 'getCostsByIssueSnapshot' || operation === 'getConversationSearchStats'
    || operation === 'getConversationLedgerCosts';
}

/** Settle with `inner`, or reject with `signal.reason` as soon as `signal` aborts. */
function rejectOnAbort<T>(inner: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    inner.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Run `operation` on its worker lane. `options.signal` aborts the caller's
 * wait: the promise rejects with `signal.reason`, a job still waiting in a
 * serial lane's FIFO is never posted, and a job already running finishes on
 * the worker with its result discarded.
 */
export function runDashboardDbJob<T>(
  operation: DashboardDbOperation,
  payload?: unknown,
  onProgress?: (progress: unknown) => void | Promise<void>,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  const { signal } = options;
  if (signal?.aborted) return Promise.reject(signal.reason);

  const key = coalescingKey(operation, payload);
  const existing = key ? sharedJobs.get(key) : undefined;
  if (existing) {
    if (onProgress) existing.progressListeners.add(onProgress);
    return existing.promise as Promise<T>;
  }

  if (!forceWorkerPath && import.meta.url.endsWith('.ts') && process.env['VITEST'] && !isPollingSnapshot(operation)) {
    const progressListeners = new Set<ProgressHandler>();
    if (onProgress) progressListeners.add(onProgress);
    const inline = runInline(operation, payload, onProgress) as Promise<T>;
    const promise = signal ? rejectOnAbort(inline, signal) : inline;
    if (key) {
      sharedJobs.set(key, { lane: workerLane(operation), promise, progressListeners });
      promise.then(
        () => sharedJobs.delete(key),
        () => sharedJobs.delete(key),
      );
    }
    return promise;
  }

  if (pending.size >= MAX_PENDING_JOBS) {
    return Promise.reject(new Error('Dashboard database worker queue is full'));
  }

  const id = randomUUID();
  const lane = workerLane(operation);
  if (operation === 'searchSessionsSemantic') {
    cancelOlderSemanticSearches();
    latestSemanticJobId = id;
  }
  const progressListeners = new Set<ProgressHandler>();
  if (onProgress) progressListeners.add(onProgress);

  const promise = new Promise<T>((resolve, reject) => {
    const timeout = operation === 'searchSessionsSemantic'
      ? setTimeout(() => {
          const job = pending.get(id);
          if (!job) return;
          pending.delete(id);
          for (const [sharedKey, sharedJob] of sharedJobs.entries()) {
            if (sharedJob.promise === promise) sharedJobs.delete(sharedKey);
          }
          if (latestSemanticJobId === id) latestSemanticJobId = null;
          reject(new Error('Semantic search timed out'));
          void workers.semantic?.terminate();
          workers.semantic = null;
        }, Number.isFinite(SEMANTIC_SEARCH_TIMEOUT_MS) ? SEMANTIC_SEARCH_TIMEOUT_MS : 15000)
      : null;
    const onAbort = () => {
      if (!pending.has(id)) return;
      pending.delete(id);
      if (timeout) clearTimeout(timeout);
      const waiters = laneWaiters.get(lane);
      const waiterIndex = waiters?.findIndex(waiter => waiter.id === id) ?? -1;
      if (waiters && waiterIndex >= 0) waiters.splice(waiterIndex, 1);
      for (const [sharedKey, sharedJob] of sharedJobs.entries()) {
        if (sharedJob.promise === promise) sharedJobs.delete(sharedKey);
      }
      // laneInFlight stays set: the lane is busy until the worker answers.
      notifyLaneIdle(lane);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const stopListening = () => signal?.removeEventListener('abort', onAbort);
    pending.set(id, {
      lane,
      operation,
      resolve: (value: unknown) => {
        stopListening();
        resolve(value as T);
      },
      reject: (err: Error) => {
        stopListening();
        reject(err);
      },
      progressListeners,
      progressChain: Promise.resolve(),
      timeout,
      enqueuedAt: Date.now(),
    });
    const post = () => {
      if (SERIAL_LANES.has(lane)) laneInFlight.set(lane, id);
      clearIdleReap(lane);
      getWorker(lane).postMessage({ id, operation, payload });
      outstanding.set(lane, (outstanding.get(lane) ?? 0) + 1);
    };
    if (SERIAL_LANES.has(lane) && laneInFlight.has(lane)) {
      const waiters = laneWaiters.get(lane) ?? [];
      waiters.push({ id, post });
      laneWaiters.set(lane, waiters);
    } else {
      post();
    }
  });

  if (key) {
    sharedJobs.set(key, { lane, promise, progressListeners });
    promise.then(
      () => sharedJobs.delete(key),
      () => sharedJobs.delete(key),
    );
  }

  return promise;
}
