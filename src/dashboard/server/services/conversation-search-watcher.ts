
import type { RuntimeName } from '@overdeck/contracts';
import { getConversationSearchConfig, type NormalizedConversationSearchConfig } from '../../../lib/config-yaml.js';
import type { pruneConversationSearchSessionsJob } from '../../../lib/conversation-search/chunk-search-jobs.js';
import { conversationEmbeddingKeyFingerprint, createConversationEmbeddingProvider } from '../../../lib/conversation-search/embedding-provider.js';
import {
  beginHarnessCoverage,
  forgetTranscriptCoverage,
  resetHarnessCoverage,
  trackTranscriptCoverage,
} from '../../../lib/conversation-search/harness-coverage.js';
import {
  recordConversationSearchFailure,
  recordConversationSearchSuccess,
  recordConversationSearchWatcherError,
  recordConversationSearchWatcherFailed,
  recordConversationSearchWatcherRestarted,
  recordConversationSearchWatcherStarted,
  recordConversationSearchWatcherStopped,
} from '../../../lib/conversation-search/health.js';
import {
  discoverConversationJsonlFiles,
  runConversationSweep,
  type ConversationIndexProgress,
  type ConversationIndexResult,
} from '../../../lib/conversation-search/indexer.js';
import { runDashboardDbJob, waitForDashboardDbLaneIdle } from './dashboard-db-task.js';
import { ConversationDirectoryWatcher, isInterruptedPollError } from './conversation-directory-watcher.js';
import { discoverTranscripts, transcriptWatchPlan, type DiscoveredTranscript } from '../../../lib/conversation-search/transcript-sources.js';
import { conversationSearchActivity, type ConversationSearchActivityTracker } from './conversation-search-activity.js';
import { startConversationSearchUpgrade, stopConversationSearchUpgrade } from './conversation-search-upgrade.js';
import { isLowData, onDataModeChange } from '../../../lib/network/data-mode.js';
import { currentNetworkLane } from '../../../lib/network/network-call.js';

interface WatcherLike {
  on(event: 'add' | 'change' | 'unlink', callback: (filePath: string) => void): WatcherLike;
  on(event: 'error', callback: (error: unknown) => void): WatcherLike;
  close(): Promise<unknown> | unknown;
}

type WatchFactory = (paths: string[] | undefined, options: { ignoreInitial: boolean; awaitWriteFinish: { stabilityThreshold: number; pollInterval: number } }) => WatcherLike;
type IndexAllFn = (options: { config: NormalizedConversationSearchConfig; roots?: string[]; signal?: AbortSignal; modifiedSince?: number; providerGeneration?: number; onProgress?: (progress: ConversationIndexProgress) => void }) => Promise<ConversationIndexResult>;
type IndexFileFn = (options: {
  filePath: string;
  config: NormalizedConversationSearchConfig;
  signal?: AbortSignal;
  modifiedSince?: number;
  providerGeneration?: number;
}) => Promise<ConversationIndexResult>;
type RemoveFileFn = (options: { filePath: string; config: NormalizedConversationSearchConfig }) => Promise<void>;

export interface ConversationSearchWatcherOptions {
  config?: NormalizedConversationSearchConfig;
  /** Only the `.jsonl` files below these folders. Left out: the transcripts of every harness (PAN-2649). */
  roots?: string[];
  debounceMs?: number;
  watchFactory?: WatchFactory;
  indexAll?: IndexAllFn;
  indexFile?: IndexFileFn;
  removeFile?: RemoveFileFn;
  maxConcurrentIndexers?: number;
  /** First restart delay after a watcher error; doubles per consecutive error. */
  restartBaseDelayMs?: number;
  /** Upper bound on the restart delay; a re-armed watcher that stays up this long counts as healthy. */
  restartMaxDelayMs?: number;
  /** Re-armed watchers in a row that may fail inside the healthy window before restarts stop. */
  maxConsecutiveRestarts?: number;
  /**
   * EINTR resubscribes allowed in a sliding minute before an EINTR counts as a
   * real failure (backoff + breaker). See isInterruptedPollError.
   */
  maxInterruptedResubscribesPerMinute?: number;
  log?: Pick<Console, 'log' | 'warn'>;
  /** PAN-5609 — the indexing-activity tracker; defaults to the dashboard's singleton. */
  activity?: ConversationSearchActivityTracker;
  /**
   * PAN-5850 — also run the background index upgrade (conversation-search-upgrade.ts).
   * Only the dashboard's own start in main.ts sets it; tests never do.
   */
  startUpgrade?: boolean;
}

const DEFAULT_DEBOUNCE_MS = 250;
const DEFAULT_WRITE_STABILITY_MS = 250;
const DEFAULT_WRITE_POLL_MS = 50;
const DEFAULT_RESTART_BASE_DELAY_MS = 1_000;
const DEFAULT_RESTART_MAX_DELAY_MS = 60_000;
const DEFAULT_MAX_CONSECUTIVE_RESTARTS = 5;
const DEFAULT_MAX_INTERRUPTED_RESUBSCRIBES_PER_MINUTE = 30;
const INTERRUPTED_RESUBSCRIBE_WINDOW_MS = 60_000;
/**
 * Fixed, non-growing delay before an EINTR resubscribe. Parcel drops the dead
 * backend from its (unlocked) shared map on its own thread right after queuing
 * the error callback; a tick of slack keeps the new subscribe from picking up
 * the dying backend.
 */
const INTERRUPTED_RESUBSCRIBE_DELAY_MS = 50;
/** Catch-up looks back this far before the first watcher error, for writes whose events were lost as it died. */
const CATCH_UP_MARGIN_MS = 5_000;

let activeWatcher: ConversationSearchWatcher | null = null;
/** Set by startConversationSearchWatcher({ startUpgrade: true }); syncs then restart the upgrade with the watcher. */
let upgradeEnabled = false;
/** PAN-6461: each watcher instance takes the next value. */
let nextWatcherGeneration = 0;

/**
 * PAN-6437: the default index, prune and remove run on the DB worker's serial
 * `conversation-index` lane, through the worker's one cached embeddings handle
 * and embedding provider. The dashboard main thread never opens embeddings.db
 * or loads sqlite-vec for the watcher.
 */
const workerIndexFile: IndexFileFn = ({ filePath, config, signal, modifiedSince, providerGeneration }) =>
  runDashboardDbJob<ConversationIndexResult>(
    'indexConversationFile',
    {
      filePath,
      config,
      ...(modifiedSince != null ? { modifiedSince } : {}),
      ...(providerGeneration != null ? { providerGeneration } : {}),
    },
    undefined,
    { signal },
  );

/** Drop a deleted transcript's chunks and indexing cursor so search stops surfacing it. */
const workerRemoveFile: RemoveFileFn = async ({ filePath, config }) => {
  await runDashboardDbJob<void>('removeConversationSearchFile', { filePath, config });
};

/** Runs one index job, and tells the search what it can say about the transcript's harness (PAN-2649). */
async function withCoverage(filePath: string, index: () => Promise<ConversationIndexResult>): Promise<ConversationIndexResult> {
  const done = trackTranscriptCoverage(filePath);
  try {
    const result = await index();
    done(result.disabled || result.notRead ? null : result.errors.length > 0 ? 'failed' : 'indexed');
    return result;
  } catch (error) {
    done(isMissingFileError(error) || isAbortError(error) ? null : 'failed');
    throw error;
  }
}

/** Drops deleted transcripts from the index. With `found`, tells the search which transcripts exist and which are not indexed yet. */
async function pruneIndex(
  config: NormalizedConversationSearchConfig,
  files: string[],
  signal: AbortSignal | undefined,
  found?: { transcripts: readonly DiscoveredTranscript[]; unreadable: ReadonlySet<RuntimeName> },
): Promise<{ pruned: number } | { unavailableReason: string }> {
  const pruned = await runDashboardDbJob<Awaited<ReturnType<typeof pruneConversationSearchSessionsJob>>>(
    'pruneConversationSearchSessions',
    { dbPath: config.dbPath, model: config.model, files },
    undefined,
    { signal },
  );
  if (!pruned.available) return { unavailableReason: pruned.reason };
  if (found) beginHarnessCoverage({ ...found, withoutCursor: pruned.value.withoutCursor });
  return { pruned: pruned.value.pruned };
}

/**
 * A full sweep: discovery and progress stay on the main thread, and each file
 * is its own worker job, so an abort stops the sweep at the next file.
 */
const workerIndexAll: IndexAllFn = async ({ config, roots, signal, modifiedSince, providerGeneration, onProgress }) => {
  const unreadable = new Set<RuntimeName>();
  const transcripts = roots ? null : await discoverTranscripts({ signal, unreadable });
  const files = transcripts?.map(({ path }) => path) ?? await discoverConversationJsonlFiles(roots!, signal);
  return runConversationSweep({
    files,
    signal,
    onProgress,
    runners: {
      prune: (paths) => pruneIndex(config, paths, signal, transcripts ? { transcripts, unreadable } : undefined),
      indexFile: (filePath) => withCoverage(filePath, () => workerIndexFile({ filePath, config, signal, modifiedSince, providerGeneration })),
    },
  });
};

function watcherSignature(config: NormalizedConversationSearchConfig, roots: string[] | undefined): string {
  return JSON.stringify({
    enabled: config.enabled,
    provider: config.provider,
    model: config.model,
    apiKeyRef: config.apiKeyRef ?? null,
    dbPath: config.dbPath,
    roots: roots ?? null,
    keyFingerprint: conversationEmbeddingKeyFingerprint(config),
  });
}

export class ConversationSearchWatcher {
  private readonly config: NormalizedConversationSearchConfig;
  private readonly roots: string[] | undefined;
  private readonly debounceMs: number;
  private readonly watchFactory: WatchFactory;
  private readonly indexAll: IndexAllFn;
  private readonly indexFile: IndexFileFn;
  private readonly removeFile: RemoveFileFn;
  private readonly maxConcurrentIndexers: number;
  private readonly restartBaseDelayMs: number;
  private readonly restartMaxDelayMs: number;
  private readonly maxConsecutiveRestarts: number;
  private readonly maxInterruptedResubscribesPerMinute: number;
  private readonly log: Pick<Console, 'log' | 'warn'>;
  private readonly activity: ConversationSearchActivityTracker;
  readonly signature: string;
  private watcher: WatcherLike | null = null;
  private stopped = false;
  private activeIndexers = 0;
  private abortController: AbortController | null = null;
  private startupTask: Promise<void> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  /** Watcher errors in a row, each within `restartMaxDelayMs` of the last re-arm; drives the backoff. */
  private consecutiveWatcherErrors = 0;
  private lastArmedAt = 0;
  /** When the watcher first went down and no catch-up has covered it yet (epoch ms). */
  private outageStartedAt: number | null = null;
  /** A restart happened while a sweep was running; run the catch-up once it ends. */
  private catchUpPending = false;
  private breakerTripped = false;
  /** Low-data mode was on at the start: the startup sweep runs when it is off. */
  private startupHeld = false;
  private stopDataModeListener: (() => void) | null = null;
  /** When each recent EINTR resubscribe happened; pruned to the last minute. */
  private interruptedResubscribes: number[] = [];
  private readonly activeTasks = new Set<Promise<void>>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly queued = new Set<string>();
  private readonly inFlight = new Set<string>();
  private readonly rerun = new Set<string>();
  /**
   * Unlink prunes run one at a time (PAN-6437): a burst of deletions queues
   * here instead of filling the DB worker's job budget. The single embeddings
   * handle (PAN-5812's goal) is now the worker's cached handle.
   */
  private removeChain: Promise<void> = Promise.resolve();
  /** PAN-6461: unlink removals not yet settled, per path; drainQueue holds that path's index until 0. */
  private readonly pendingRemovals = new Map<string, number>();
  /** PAN-6461: sent with every index job; see providerFor() in chunk-search-jobs.ts. */
  private readonly providerGeneration = ++nextWatcherGeneration;

  constructor(options: ConversationSearchWatcherOptions = {}) {
    this.config = options.config ?? getConversationSearchConfig();
    this.roots = options.roots;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.signature = watcherSignature(this.config, this.roots);
    this.watchFactory = options.watchFactory ?? ((paths) => new ConversationDirectoryWatcher(paths ?? transcriptWatchPlan()));
    this.indexAll = options.indexAll ?? workerIndexAll;
    this.indexFile = options.indexFile ?? workerIndexFile;
    this.removeFile = options.removeFile ?? workerRemoveFile;
    this.maxConcurrentIndexers = Math.max(1, options.maxConcurrentIndexers ?? 1);
    this.restartBaseDelayMs = Math.max(1, options.restartBaseDelayMs ?? DEFAULT_RESTART_BASE_DELAY_MS);
    this.restartMaxDelayMs = Math.max(this.restartBaseDelayMs, options.restartMaxDelayMs ?? DEFAULT_RESTART_MAX_DELAY_MS);
    this.maxConsecutiveRestarts = Math.max(0, options.maxConsecutiveRestarts ?? DEFAULT_MAX_CONSECUTIVE_RESTARTS);
    this.maxInterruptedResubscribesPerMinute = Math.max(0, options.maxInterruptedResubscribesPerMinute ?? DEFAULT_MAX_INTERRUPTED_RESUBSCRIBES_PER_MINUTE);
    this.log = options.log ?? console;
    this.activity = options.activity ?? conversationSearchActivity;
  }

  /** The restart circuit breaker tripped; only a fresh watcher (restart or settings save) retries. */
  get failed(): boolean {
    return this.breakerTripped;
  }

  start(): void {
    if (this.stopped) return;
    this.abortController = new AbortController();
    recordConversationSearchWatcherStarted();
    // PAN-7396: indexing sends the text to the embedding provider, so it waits while low-data mode is on.
    this.stopDataModeListener = onDataModeChange(({ low }) => { if (!low) this.resumeAfterLowData(); });
    // A reindex the operator started runs.
    if (isLowData() && currentNetworkLane() !== 'foreground') {
      this.startupHeld = true;
      this.checkCoverage();
    } else this.runFullIndex('startup');
    this.armWatcher();
  }

  /** The held sweep would say what is not indexed yet. This says it now, and sends nothing over the network (PAN-2649). */
  private checkCoverage(): void {
    if (this.roots) return;
    const signal = this.abortController?.signal;
    const unreadable = new Set<RuntimeName>();
    const task: Promise<void> = discoverTranscripts({ signal, unreadable })
      .then(async (transcripts) => { await pruneIndex(this.config, transcripts.map(({ path }) => path), signal, { transcripts, unreadable }); })
      .catch((error: unknown) => {
        if (!isAbortError(error)) this.log.warn('[conversation-search] could not check what is indexed:', error);
      })
      .finally(() => { this.activeTasks.delete(task); });
    this.activeTasks.add(task);
  }

  private resumeAfterLowData(): void {
    if (this.stopped) return;
    if (this.startupHeld) {
      this.startupHeld = false;
      this.runFullIndex('startup');
      return;
    }
    if (this.catchUpPending && !this.startupTask && this.watcher) this.runFullIndex('catch-up');
    else this.drainQueue();
  }

  /**
   * Sweep every transcript, newest first. At startup this catches up on transcripts written while
   * the dashboard was down. After a watcher restart it catches up on the ones
   * written while the watcher was dead, and only those: files whose mtime
   * predates the outage are skipped from their stat, so a flapping watcher does
   * not re-read every transcript on each restart.
   */
  private runFullIndex(label: 'startup' | 'catch-up'): void {
    const signal = this.abortController?.signal;
    if (!signal) return;
    const batch = this.activity.beginBatch(label);
    let modifiedSince: number | undefined;
    if (label === 'catch-up') {
      // Capture and clear: a later error starts a new outage window.
      modifiedSince = (this.outageStartedAt ?? Date.now()) - CATCH_UP_MARGIN_MS;
      this.outageStartedAt = null;
      this.catchUpPending = false;
    }
    const startupT0 = performance.now();
    this.startupTask = this.indexAll({
      config: this.config,
      roots: this.roots,
      signal,
      providerGeneration: this.providerGeneration,
      onProgress: (progress) => batch.progress(progress),
      ...(modifiedSince != null ? { modifiedSince } : {}),
    })
      .then((result) => {
        if (signal.aborted || this.stopped) return;
        if (result.disabled) {
          this.log.warn(`[conversation-search] ${label} index skipped: ${result.unavailableReason ?? 'disabled'}`);
        } else if (result.errors.length > 0) {
          // PAN-3771: surface per-file embed failures (e.g. exhausted credits)
          // through the health state instead of only the log.
          const message = result.errors[result.errors.length - 1]?.message ?? `${label} indexing reported errors`;
          recordConversationSearchFailure(message);
          batch.recordError(message);
          const prunedNote = result.sessionsPruned > 0 ? `, pruned ${result.sessionsPruned} stale session${result.sessionsPruned === 1 ? '' : 's'}` : '';
          this.log.warn(`[conversation-search] ${label} indexed with ${result.errors.length} error${result.errors.length === 1 ? '' : 's'} across ${result.filesScanned} file${result.filesScanned === 1 ? '' : 's'}${prunedNote}: ${result.errors[0]?.message}`);
        } else {
          recordConversationSearchSuccess({ embedded: result.chunksIndexed > 0 });
          const prunedNote = result.sessionsPruned > 0 ? `, pruned ${result.sessionsPruned} stale session${result.sessionsPruned === 1 ? '' : 's'}` : '';
          this.log.log(`[conversation-search] ${label} indexed ${result.chunksIndexed} chunk${result.chunksIndexed === 1 ? '' : 's'} across ${result.filesScanned} file${result.filesScanned === 1 ? '' : 's'}${prunedNote}`);
        }
        if (label === 'startup') this.log.log(`[boot-timing] conversation-search startup index completed at +${Math.round(performance.now() - startupT0)}ms`);
      })
      .catch((error) => {
        if (!isAbortError(error)) {
          this.log.warn(`[conversation-search] ${label} index failed:`, error);
          batch.recordError(error);
        }
        if (label === 'startup') this.log.log(`[boot-timing] conversation-search startup index failed at +${Math.round(performance.now() - startupT0)}ms`);
      })
      .finally(() => {
        batch.end();
        this.startupTask = null;
        if (this.catchUpPending && !this.stopped && this.watcher && !isLowData()) {
          this.runFullIndex('catch-up');
          return;
        }
        this.drainQueue();
      });
  }

  private armWatcher(): void {
    const watcher = this.watchFactory(this.roots, {
      ignoreInitial: true,
      awaitWriteFinish: {
        stabilityThreshold: DEFAULT_WRITE_STABILITY_MS,
        pollInterval: DEFAULT_WRITE_POLL_MS,
      },
    });
    this.watcher = watcher;
    this.lastArmedAt = Date.now();
    watcher
      .on('add', (filePath) => this.onFileEvent(watcher, filePath, 'index'))
      .on('change', (filePath) => this.onFileEvent(watcher, filePath, 'index'))
      .on('unlink', (filePath) => this.onFileEvent(watcher, filePath, 'remove'))
      .on('error', (error) => this.onWatcherError(watcher, error));
  }

  private onFileEvent(watcher: WatcherLike, filePath: string, action: 'index' | 'remove'): void {
    if (watcher !== this.watcher) return;
    if (action === 'index') this.schedule(filePath);
    else this.remove(filePath);
  }

  /**
   * PAN-3915: a watcher error (e.g. parcel's "Unable to poll: Interrupted
   * system call") can leave the subscription dead, and no event would ever
   * arrive again. Close it and re-arm after a bounded exponential backoff.
   */
  private onWatcherError(watcher: WatcherLike, error: unknown): void {
    if (this.stopped || watcher !== this.watcher) return;
    this.watcher = null;
    const now = Date.now();
    this.outageStartedAt ??= now;
    if (this.tryInterruptedResubscribe(watcher, error, now)) return;
    // Only a watcher that stayed up for a full backoff cap starts the backoff over,
    // so an error loop (even one with events in between) cannot restart faster.
    if (now - this.lastArmedAt >= this.restartMaxDelayMs) this.consecutiveWatcherErrors = 0;
    this.closeErroredWatcher(watcher);
    // Circuit breaker: every re-armed watcher failed inside the healthy window.
    if (this.consecutiveWatcherErrors >= this.maxConsecutiveRestarts) {
      this.breakerTripped = true;
      recordConversationSearchWatcherFailed(error);
      this.log.warn(`[conversation-search] watcher failed ${this.consecutiveWatcherErrors + 1} times in a row; not restarting until the dashboard restarts or conversation-search settings are saved:`, error);
      return;
    }
    const delayMs = Math.min(this.restartMaxDelayMs, this.restartBaseDelayMs * 2 ** this.consecutiveWatcherErrors);
    this.consecutiveWatcherErrors += 1;
    recordConversationSearchWatcherError(error, delayMs);
    this.log.warn(`[conversation-search] watcher error, restarting in ${delayMs}ms:`, error);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopped) return;
      this.rearmAndCatchUp();
      this.log.log('[conversation-search] watcher restarted');
    }, delayMs);
  }

  /**
   * PAN-4193: an EINTR from parcel's inotify poll (see isInterruptedPollError)
   * is a signal landing on the backend thread, not a broken watch. Resubscribe
   * after a fixed tick with no backoff, and leave the breaker's counter and
   * healthy window alone. Past the per-minute cap it falls through and counts
   * as a real failure. Returns whether the error was handled here.
   */
  private tryInterruptedResubscribe(watcher: WatcherLike, error: unknown, now: number): boolean {
    if (!isInterruptedPollError(error)) return false;
    this.interruptedResubscribes = this.interruptedResubscribes.filter((at) => now - at < INTERRUPTED_RESUBSCRIBE_WINDOW_MS);
    if (this.interruptedResubscribes.length >= this.maxInterruptedResubscribesPerMinute) {
      this.log.warn(`[conversation-search] watcher interrupted ${this.interruptedResubscribes.length} times in the last minute; treating it as a failure`);
      return false;
    }
    this.interruptedResubscribes.push(now);
    this.closeErroredWatcher(watcher);
    recordConversationSearchWatcherError(error, INTERRUPTED_RESUBSCRIBE_DELAY_MS);
    this.log.log('[conversation-search] watcher poll interrupted (EINTR), resubscribing');
    // Resubscribing must not look like a fresh arm to the breaker's healthy window.
    const armedAt = this.lastArmedAt;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopped) return;
      this.rearmAndCatchUp();
      this.lastArmedAt = armedAt;
    }, INTERRUPTED_RESUBSCRIBE_DELAY_MS);
    return true;
  }

  private rearmAndCatchUp(): void {
    this.armWatcher();
    recordConversationSearchWatcherRestarted();
    // Transcripts written while the watcher was dead produced no events. A
    // sweep already running may have passed them, so queue one after it.
    if (this.startupTask || isLowData()) this.catchUpPending = true;
    else this.runFullIndex('catch-up');
  }

  private closeErroredWatcher(watcher: WatcherLike): void {
    const closing = Promise.resolve()
      .then(() => watcher.close())
      .then(() => undefined, (closeError: unknown) => {
        this.log.warn('[conversation-search] failed to close errored watcher:', closeError);
      })
      .finally(() => {
        this.activeTasks.delete(closing);
      });
    this.activeTasks.add(closing);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.stopDataModeListener?.();
    recordConversationSearchWatcherStopped();
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    this.queued.clear();
    this.rerun.clear();
    this.activity.resetQueue();
    this.abortController?.abort();
    const watcher = this.watcher;
    this.watcher = null;
    if (watcher) await watcher.close();
    await Promise.allSettled([
      ...(this.startupTask ? [this.startupTask] : []),
      ...this.activeTasks,
    ]);
    this.abortController = null;
    resetHarnessCoverage();
  }

  private schedule(filePath: string): void {
    if (this.stopped || !filePath.endsWith('.jsonl')) return;
    const existing = this.pending.get(filePath);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.pending.delete(filePath);
      if (this.stopped) return;
      this.enqueue(filePath);
    }, this.debounceMs);
    this.pending.set(filePath, timer);
  }

  /**
   * PAN-5609 — report the current watcher queue to the activity tracker.
   * `rerun` counts as waiting work too (CodeRabbit): a file re-queues there
   * while its current index pass is still in flight, so the indicator must
   * not report zero waiting files until that pass finishes. Moving a file
   * from `rerun` to `queued` (the task `.finally` below) is a net-zero change
   * to this total, so the reported count does not jump at that transition.
   */
  private reportQueue(startedFile?: string): void {
    if (this.stopped) return;
    this.activity.setQueue(this.queued.size + this.rerun.size, this.inFlight.size, startedFile);
  }

  private enqueue(filePath: string): void {
    if (this.inFlight.has(filePath)) {
      this.rerun.add(filePath);
      this.reportQueue();
      return;
    }
    this.queued.add(filePath);
    this.reportQueue();
    this.drainQueue();
  }

  private remove(filePath: string): void {
    if (this.stopped || !filePath.endsWith('.jsonl')) return;
    // A pending or queued index for a now-deleted file would only fail on ENOENT.
    const timer = this.pending.get(filePath);
    if (timer) clearTimeout(timer);
    this.pending.delete(filePath);
    this.queued.delete(filePath);
    this.rerun.delete(filePath);
    this.reportQueue();
    forgetTranscriptCoverage(filePath);
    this.pendingRemovals.set(filePath, (this.pendingRemovals.get(filePath) ?? 0) + 1);
    const task: Promise<void> = this.removeChain = this.removeChain
      .then(() => this.removeFile({ filePath, config: this.config }))
      .catch((error: unknown) => {
        this.log.warn(`[conversation-search] failed to prune deleted session ${filePath}:`, error);
      })
      .finally(() => {
        this.activeTasks.delete(task);
        const remaining = (this.pendingRemovals.get(filePath) ?? 1) - 1;
        if (remaining > 0) this.pendingRemovals.set(filePath, remaining);
        else this.pendingRemovals.delete(filePath);
        this.drainQueue();
      });
    this.activeTasks.add(task);
  }

  /**
   * New messages do not wait for a running sweep, which can take many minutes
   * (PAN-2649 D-12). The sweep sends one file per job to the serial
   * `conversation-index` lane, so a job from here runs after the current file and
   * reads the cursor that file left.
   */
  private drainQueue(): void {
    if (this.stopped || isLowData()) return;
    const signal = this.abortController?.signal;
    while (this.activeIndexers < this.maxConcurrentIndexers && this.queued.size > 0) {
      // PAN-6461: a path with an unsettled unlink removal waits; other paths drain.
      let filePath: string | undefined;
      for (const candidate of this.queued) {
        if (!this.pendingRemovals.has(candidate)) {
          filePath = candidate;
          break;
        }
      }
      if (filePath === undefined) break;
      this.queued.delete(filePath);
      this.inFlight.add(filePath);
      this.activeIndexers += 1;
      this.reportQueue(filePath);
      const task = withCoverage(filePath, () => this.indexFile({ filePath, config: this.config, signal, providerGeneration: this.providerGeneration }))
        .then((result) => {
          if (result.disabled) return;
          // PAN-5609: a stopped watcher's in-flight completions must not bleed
          // into a replacement watcher's burst (CodeRabbit).
          if (!this.stopped) this.activity.recordIncrementalFile(result.chunksIndexed);
          const firstError = result.errors[0];
          if (firstError) {
            recordConversationSearchFailure(firstError.message);
            if (!this.stopped) this.activity.recordIncrementalError(firstError.message);
          } else {
            recordConversationSearchSuccess({ embedded: result.chunksIndexed > 0 });
          }
        }, (error) => {
          if (isMissingFileError(error)) {
            // PAN-3915: deleted mid-index; the unlink handler prunes it.
            return;
          }
          if (!isAbortError(error)) {
            recordConversationSearchFailure(error);
            if (!this.stopped) this.activity.recordIncrementalError(error);
            this.log.warn(`[conversation-search] failed to index ${filePath}:`, error);
          }
        })
        .finally(() => {
          this.activeTasks.delete(task);
          this.activeIndexers = Math.max(0, this.activeIndexers - 1);
          this.inFlight.delete(filePath);
          if (this.rerun.delete(filePath) && !this.stopped) this.queued.add(filePath);
          this.reportQueue();
          this.drainQueue();
        });
      this.activeTasks.add(task);
    }
  }
}

export function startConversationSearchWatcher(options: ConversationSearchWatcherOptions = {}): ConversationSearchWatcher | null {
  upgradeEnabled = options.startUpgrade === true;
  const config = options.config ?? getConversationSearchConfig();
  if (!config.enabled) {
    options.log?.log?.('[conversation-search] watcher disabled by config');
    return null;
  }
  const provider = createConversationEmbeddingProvider({ config });
  if (!provider.enabled) {
    options.log?.warn?.(`[conversation-search] watcher disabled: ${provider.unavailableReason ?? 'embedding provider unavailable'}`);
    return null;
  }
  if (activeWatcher) return activeWatcher;
  activeWatcher = new ConversationSearchWatcher({ ...options, config });
  activeWatcher.start();
  if (upgradeEnabled) startConversationSearchUpgrade(config);
  return activeWatcher;
}

/**
 * Stop the watcher. `drainIndexLane` also waits for any conversation-index job
 * the DB worker already accepted, so a caller that resets cursors next (the full
 * reindex route) cannot be overwritten by a late write (PAN-6461). Shutdown and
 * settings restarts do not drain.
 */
export async function stopConversationSearchWatcher(options: { drainIndexLane?: boolean } = {}): Promise<void> {
  const watcher = activeWatcher;
  activeWatcher = null;
  await stopConversationSearchUpgrade();
  if (watcher) await watcher.stop();
  if (options.drainIndexLane) await waitForDashboardDbLaneIdle('conversation-index');
}

/**
 * PAN-6770: overlapping syncs (two settings saves, or a save during a reindex) run one at a time.
 * Otherwise a sync that awaits the old watcher's stop overwrites, and orphans, a watcher a later sync
 * started. A failed turn must not wedge later syncs.
 */
let syncQueue: Promise<unknown> = Promise.resolve();

export function syncConversationSearchWatcher(options: ConversationSearchWatcherOptions = {}): Promise<ConversationSearchWatcher | null> {
  const turn = syncQueue.then(() => syncConversationSearchWatcherNow(options));
  syncQueue = turn.then(() => undefined, () => undefined);
  return turn;
}

async function syncConversationSearchWatcherNow(options: ConversationSearchWatcherOptions): Promise<ConversationSearchWatcher | null> {
  const config = options.config ?? getConversationSearchConfig();
  const { roots } = options;
  if (!config.enabled) {
    await stopConversationSearchWatcher();
    options.log?.log?.('[conversation-search] watcher stopped because config is disabled');
    return null;
  }
  const provider = createConversationEmbeddingProvider({ config });
  if (!provider.enabled) {
    await stopConversationSearchWatcher();
    options.log?.warn?.(`[conversation-search] watcher stopped because embedding provider is unavailable: ${provider.unavailableReason ?? 'unknown'}`);
    return null;
  }

  const signature = watcherSignature(config, roots);
  // A watcher whose restart breaker tripped is replaced even when nothing
  // changed: saving the settings is the operator's retry.
  if (activeWatcher?.signature === signature && !activeWatcher.failed) return activeWatcher;

  if (activeWatcher) {
    await stopConversationSearchWatcher();
    options.log?.log?.('[conversation-search] watcher restarting because config changed');
  }
  activeWatcher = new ConversationSearchWatcher({ ...options, config });
  activeWatcher.start();
  if (upgradeEnabled) startConversationSearchUpgrade(config);
  return activeWatcher;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
