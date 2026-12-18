import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FeatureRegistryEntry } from '@overdeck/contracts';
import type { BriefingSnapshot } from '../read-model.js';
import { assembleLiveBriefingMarkdown } from '../../../lib/briefing-assembler.js';
import { resolveSessionContextBriefingPath } from '../../../lib/briefing-freshness.js';
import { listFeatureRegistryEntries } from '../../../lib/registry/feature-registry-storage.js';

export interface SessionContextWriter {
  schedule(): void;
  writeNow(): Promise<void>;
  stop(): void;
}

export interface StartSessionContextWriterOptions {
  readSnapshot: () => Promise<BriefingSnapshot>;
  subscribe: (listener: () => void) => () => void;
  debounceMs?: number;
  /** Upper bound from the first trigger of a burst to the write; absent = pure trailing debounce. */
  maxWaitMs?: number;
  path?: string;
  now?: () => Date;
  mkdir?: typeof mkdir;
  writeFile?: typeof writeFile;
  listRegistryEntries?: () => Promise<FeatureRegistryEntry[]>;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  logger?: Pick<Console, 'error' | 'warn'>;
}

export function startSessionContextWriter(options: StartSessionContextWriterOptions): SessionContextWriter {
  const debounceMs = options.debounceMs ?? 500;
  const maxWaitMs = options.maxWaitMs;
  const path = options.path ?? resolveSessionContextBriefingPath();
  const mkdirFn = options.mkdir ?? mkdir;
  const writeFileFn = options.writeFile ?? writeFile;
  const listRegistryEntriesFn = options.listRegistryEntries ?? (() => listFeatureRegistryEntries({ limit: 50 }));
  const setTimeoutFn = options.setTimeout ?? setTimeout;
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout;
  const now = options.now ?? (() => new Date());
  const logger = options.logger ?? console;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let writing = false;
  let pendingAfterWrite = false;

  const writeLatest = async (): Promise<void> => {
    if (stopped) return;
    if (writing) {
      pendingAfterWrite = true;
      return;
    }

    writing = true;
    try {
      const [snapshot, registryEntries] = await Promise.all([
        options.readSnapshot(),
        readRegistryEntries(listRegistryEntriesFn, logger),
      ]);
      const content = await assembleLiveBriefingMarkdown({ snapshot, registryEntries, now: now() });
      await mkdirFn(dirname(path), { recursive: true });
      await writeFileFn(path, content, 'utf8');
    } catch (error) {
      logger.error('[session-context] Failed to write live briefing:', error);
    } finally {
      writing = false;
      if (pendingAfterWrite && !stopped) {
        pendingAfterWrite = false;
        schedule();
      }
    }
  };

  // PAN-6439: a steady event stream re-arms the debounce; maxWaitMs caps how
  // long the first trigger of a burst can wait for its write.
  let burstStartedAt: number | null = null;
  const schedule = (): void => {
    if (stopped) return;
    const nowMs = Date.now();
    if (timer) {
      if (maxWaitMs !== undefined && burstStartedAt !== null && nowMs - burstStartedAt >= maxWaitMs) return;
      clearTimeoutFn(timer);
    } else if (burstStartedAt === null) {
      // A burst deferred by an active write keeps its original start (PAN-6439 review).
      burstStartedAt = nowMs;
    }
    const untilMaxWait = maxWaitMs === undefined
      ? debounceMs
      : Math.max(0, maxWaitMs - (nowMs - (burstStartedAt ?? nowMs)));
    timer = setTimeoutFn(() => {
      timer = null;
      if (writing) {
        // writeLatest would only defer; keep the burst deadline for the follow-up.
        pendingAfterWrite = true;
        return;
      }
      burstStartedAt = null;
      void writeLatest();
    }, Math.min(debounceMs, untilMaxWait));
  };

  const unsubscribe = options.subscribe(schedule);
  void writeLatest();

  return {
    schedule,
    writeNow: writeLatest,
    stop() {
      stopped = true;
      burstStartedAt = null;
      if (timer) {
        clearTimeoutFn(timer);
        timer = null;
      }
      unsubscribe();
    },
  };
}

async function readRegistryEntries(
  listRegistryEntries: () => Promise<FeatureRegistryEntry[]>,
  logger: Pick<Console, 'warn'>,
): Promise<FeatureRegistryEntry[]> {
  try {
    return await listRegistryEntries();
  } catch (error) {
    logger.warn('[session-context] Failed to load feature registry entries:', error);
    return [];
  }
}
