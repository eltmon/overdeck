/**
 * Conversation-search index upgrade runner (PAN-5850 WI-7).
 *
 * Moves an index built before schema v3 to v3 in the background, with no
 * reindex and no re-embedding of existing chunks:
 *
 *   1. origin phase: tag existing user chunks `prompt` or `injected`;
 *   2. bit phase: quantize existing float vectors into the bit and int8 tables
 *      (the semantic leg reports `building` until this finishes);
 *   3. file phase: newest transcript first, rescan the file for queued
 *      (mid-turn) messages and index them, then purge the chunks its
 *      api-request-blob lines produced. A file is purged only after its scan
 *      resolved, because the blob copy was the only indexed copy of each
 *      historic queued message.
 *
 * Every DB step runs as an `upgradeConversationSearchIndex` job on the DB
 * worker's `long` lane, one bounded batch per job. Progress lives in the DB
 * (db_config cursors and file_cursors.upgrade_version), so a dashboard restart
 * resumes where the last run stopped. One runner per process; the watcher
 * starts it (startConversationSearchWatcher({ startUpgrade: true })).
 */
import { stat as statFile } from 'node:fs/promises';

import type { NormalizedConversationSearchConfig } from '../../../lib/config-yaml.js';
import type { ChunkSearchJobResult, UpgradeIndexJobValue, UpgradeIndexStep } from '../../../lib/conversation-search/chunk-search-jobs.js';
import { createConversationEmbeddingProvider } from '../../../lib/conversation-search/embedding-provider.js';
import { scanConversationFileForUpgrade, type ConversationUpgradeScanResult } from '../../../lib/conversation-search/indexer.js';
import { sessionIdFromPath } from '../../../lib/conversation-search/transcript-paths.js';
import { runDashboardDbJob } from './dashboard-db-task.js';
import { isLowData } from '../../../lib/network/data-mode.js';

/** Pause between upgrade jobs, so the `long` lane and the indexer's write lock stay available. */
export const UPGRADE_PAUSE_MS = 250;
/** Wait before retrying a failed upgrade step. */
export const UPGRADE_RETRY_MS = 60_000;
const FILE_LOG_EVERY = 50;

export type ConversationSearchUpgradePhase = 'idle' | 'origin' | 'bit' | 'files' | 'done' | 'stopped';

export interface ConversationSearchUpgradeProgress {
  phase: ConversationSearchUpgradePhase;
  filesTotal: number;
  filesDone: number;
}

type UpgradeJobPayload = { dbPath: string; model: string } & UpgradeIndexStep;

export interface ConversationSearchUpgradeDeps {
  runJob: (payload: UpgradeJobPayload, signal: AbortSignal) => Promise<ChunkSearchJobResult<UpgradeIndexJobValue>>;
  scanFile: (options: { filePath: string; config: NormalizedConversationSearchConfig; signal: AbortSignal }) => Promise<ConversationUpgradeScanResult>;
  stat: (filePath: string) => Promise<{ mtimeMs: number }>;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  log: Pick<Console, 'log' | 'warn'>;
  providerEnabled: (config: NormalizedConversationSearchConfig) => boolean;
}

const defaultDeps: ConversationSearchUpgradeDeps = {
  runJob: (payload, signal) => runDashboardDbJob<ChunkSearchJobResult<UpgradeIndexJobValue>>(
    'upgradeConversationSearchIndex', payload, undefined, { signal },
  ),
  scanFile: (options) => scanConversationFileForUpgrade(options),
  stat: (filePath) => statFile(filePath),
  sleep: abortableSleep,
  log: console,
  providerEnabled: (config) => createConversationEmbeddingProvider({ config }).enabled,
};

let active: { controller: AbortController; done: Promise<void>; progress: ConversationSearchUpgradeProgress } | null = null;

/** Start the single upgrade runner; a second call while one runs does nothing. */
export function startConversationSearchUpgrade(
  config: NormalizedConversationSearchConfig,
  deps: Partial<ConversationSearchUpgradeDeps> = {},
): void {
  if (active) return;
  const resolved = { ...defaultDeps, ...deps };
  const controller = new AbortController();
  const progress: ConversationSearchUpgradeProgress = { phase: 'idle', filesTotal: 0, filesDone: 0 };
  const done = runUpgrade(config, resolved, controller.signal, progress).catch((error: unknown) => {
    if (controller.signal.aborted) return;
    resolved.log.warn('[conversation-search] index upgrade stopped unexpectedly:', error);
  });
  active = { controller, done, progress };
}

/** Abort the runner and wait for it to end. */
export async function stopConversationSearchUpgrade(): Promise<void> {
  const runner = active;
  active = null;
  if (!runner) return;
  runner.controller.abort();
  await runner.done;
  runner.progress.phase = 'stopped';
}

export function getConversationSearchUpgradeProgress(): ConversationSearchUpgradeProgress | null {
  return active ? { ...active.progress } : null;
}

async function runUpgrade(
  config: NormalizedConversationSearchConfig,
  deps: ConversationSearchUpgradeDeps,
  signal: AbortSignal,
  progress: ConversationSearchUpgradeProgress,
): Promise<void> {
  const dbRef = { dbPath: config.dbPath, model: config.model };

  /** Run one step, retrying it after UPGRADE_RETRY_MS on any failure, until it answers. */
  const runStep = async (step: UpgradeIndexStep): Promise<UpgradeIndexJobValue> => {
    for (;;) {
      signal.throwIfAborted();
      // PAN-7396: the upgrade embeds text it finds, so it waits for a normal link.
      while (isLowData()) await deps.sleep(UPGRADE_RETRY_MS, signal);
      try {
        const result = await deps.runJob({ ...dbRef, ...step }, signal);
        if (!result.available) throw new Error(result.reason);
        return result.value;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        deps.log.warn('[conversation-search] index upgrade step failed; retrying in 60 s:', error);
        await deps.sleep(UPGRADE_RETRY_MS, signal);
      }
    }
  };

  const runPhase = async (phase: 'origin' | 'bit'): Promise<void> => {
    progress.phase = phase;
    deps.log.log(`[conversation-search] index upgrade: ${phase} phase started`);
    while (!(await runStep({ step: phase })).done) await deps.sleep(UPGRADE_PAUSE_MS, signal);
    deps.log.log(`[conversation-search] index upgrade: ${phase} phase finished`);
  };

  await runPhase('origin');
  await deps.sleep(UPGRADE_PAUSE_MS, signal);
  await runPhase('bit');

  if (!deps.providerEnabled(config)) {
    deps.log.log('[conversation-search] index upgrade: file phase skipped; the embedding provider is disabled');
    progress.phase = 'done';
    return;
  }

  progress.phase = 'files';
  const files = await newestFirst((await runStep({ step: 'list-files' })).files ?? [], deps);
  progress.filesTotal = files.length;
  deps.log.log(`[conversation-search] index upgrade: file phase started (${files.length} files)`);
  for (const filePath of files) {
    signal.throwIfAborted();
    let scan: ConversationUpgradeScanResult;
    try {
      scan = await deps.scanFile({ filePath, config, signal });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      // The file keeps upgrade_version < 3, so the next start retries it.
      deps.log.warn(`[conversation-search] index upgrade: skipped ${filePath} for this run:`, error);
      continue;
    }
    await runStep({ step: 'purge-file', filePath, sessionId: sessionIdFromPath(filePath), ranges: scan.blobRanges });
    progress.filesDone += 1;
    if (progress.filesDone % FILE_LOG_EVERY === 0) {
      deps.log.log(`[conversation-search] index upgrade: ${progress.filesDone}/${files.length} files`);
    }
    await deps.sleep(UPGRADE_PAUSE_MS, signal);
  }
  deps.log.log('[conversation-search] index upgrade: file phase finished');
  progress.phase = 'done';
}

/** Sort by mtime, newest first; a file that cannot be stat'ed sorts last. */
async function newestFirst(files: string[], deps: ConversationSearchUpgradeDeps): Promise<string[]> {
  const withTimes = await Promise.all(files.map(async (filePath) => ({
    filePath,
    mtimeMs: await deps.stat(filePath).then((stat) => stat.mtimeMs, () => -1),
  })));
  return withTimes.sort((a, b) => b.mtimeMs - a.mtimeMs).map((entry) => entry.filePath);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
