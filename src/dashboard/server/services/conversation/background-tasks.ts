/**
 * PAN-6386: scans a Claude Code session transcript for background Bash task
 * launch records and their later `<task-notification>` records, and polls their
 * output files for display in the conversation stream.
 */
import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import type { BackgroundTaskOutput, ConversationEvent } from '@overdeck/contracts';

import { openTaskOutput, resolveTaskOutputPath, type TaskOutputPathOptions } from './task-output-path.js';
import { readTaskOutputTail } from './task-output-tail.js';

export const BACKGROUND_TASK_SCAN_BYTES = 8 * 1024 * 1024;
export const BACKGROUND_TASK_MAX_TRACKED = 20;
export const BACKGROUND_TASK_IDLE_MS = 30 * 60_000;
export const BACKGROUND_TASK_POLL_MS = 2_000;

const SCAN_CHUNK_BYTES = 1024 * 1024;
const TASK_NOTIFICATION_OPEN = '<task-notification>';
const TASK_ID_TAG = /<task-id>([^<]*)<\/task-id>/;
const TOOL_USE_ID_TAG = /<tool-use-id>([^<]*)<\/tool-use-id>/;
const STATUS_TAG = /<status>([^<]*)<\/status>/;
const SUMMARY_TAG = /<summary>([^<]*)<\/summary>/;
const EXIT_CODE = /exit code (\d+)/g;

export interface ScannedBackgroundTask {
  toolUseId: string;
  taskId: string;
  output: { path: string; root: string } | null;
  launchedAt: number;
  status: 'running' | 'completed' | 'failed' | 'killed' | 'unknown-status';
  exitCode?: number;
}

interface ParsedLaunch {
  toolUseId: string;
  taskId: string;
  outputPath: string;
  at: number;
}

/** Parses a background-task launch record: a `user` record whose `toolUseResult` carries
 * `backgroundTaskId` and `backgroundOutputPath`. A record copied into a fork by
 * `forkedFrom` is skipped — its command already ran (and finished) in the parent. */
function parseLaunchRecord(line: string): ParsedLaunch | null {
  if (!line.includes('"backgroundOutputPath"')) return null;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof record !== 'object' || record === null) return null;
  if ('forkedFrom' in record) return null;
  if (!('type' in record) || record.type !== 'user') return null;
  if (!('toolUseResult' in record) || typeof record.toolUseResult !== 'object' || record.toolUseResult === null) return null;

  const toolUseResult = record.toolUseResult;
  const taskId = 'backgroundTaskId' in toolUseResult ? toolUseResult.backgroundTaskId : undefined;
  const outputPath = 'backgroundOutputPath' in toolUseResult ? toolUseResult.backgroundOutputPath : undefined;
  if (typeof taskId !== 'string' || typeof outputPath !== 'string') return null;

  if (!('message' in record) || typeof record.message !== 'object' || record.message === null) return null;
  const content = 'content' in record.message ? record.message.content : undefined;
  if (!Array.isArray(content)) return null;
  const toolResultBlock = content.find(
    (block): block is { tool_use_id: string } =>
      typeof block === 'object' && block !== null
      && 'type' in block && block.type === 'tool_result'
      && 'tool_use_id' in block && typeof block.tool_use_id === 'string',
  );
  if (!toolResultBlock) return null;

  const at = 'timestamp' in record && typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN;
  if (Number.isNaN(at)) return null;

  return { toolUseId: toolResultBlock.tool_use_id, taskId, outputPath, at };
}

interface ParsedNotification {
  taskId?: string;
  toolUseId?: string;
  status: string;
  summary?: string;
}

/** Parses a `<task-notification>` record, copying the two record-shape checks from
 * `subagents.ts` `parseTaskNotification` (not modified there). */
export function parseBackgroundTaskNotification(line: string): ParsedNotification | null {
  if (!line.includes(TASK_NOTIFICATION_OPEN)) return null;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof record !== 'object' || record === null || !('type' in record)) return null;

  let text: unknown;
  if (record.type === 'queue-operation' && 'operation' in record && record.operation === 'enqueue') {
    text = 'content' in record ? record.content : undefined;
  } else if (
    record.type === 'user'
    && 'origin' in record && typeof record.origin === 'object' && record.origin !== null
    && 'kind' in record.origin && record.origin.kind === 'task-notification'
    && 'message' in record && typeof record.message === 'object' && record.message !== null
  ) {
    text = 'content' in record.message ? record.message.content : undefined;
  }
  if (typeof text !== 'string' || !text.trimStart().startsWith(TASK_NOTIFICATION_OPEN)) return null;

  const status = STATUS_TAG.exec(text)?.[1];
  if (!status) return null;
  return {
    taskId: TASK_ID_TAG.exec(text)?.[1],
    toolUseId: TOOL_USE_ID_TAG.exec(text)?.[1],
    status,
    summary: SUMMARY_TAG.exec(text)?.[1],
  };
}

/**
 * Reads appended transcript bytes and returns the tracked background tasks, newest
 * launch kept first through newest-20 eviction order (oldest-first array). `reset` is
 * true on the call that detects a shrunk (rewritten) transcript.
 */
export function createBackgroundTaskScanner(
  sessionFile: string,
  opts?: TaskOutputPathOptions & { scanBytes?: number },
): () => Promise<{ tasks: ScannedBackgroundTask[]; reset: boolean }> {
  const scanBytes = opts?.scanBytes ?? BACKGROUND_TASK_SCAN_BYTES;
  const tasks = new Map<string, ScannedBackgroundTask>();
  let offset = 0;
  let started = false;
  let discardPartialLine = false;
  let remainder = '';
  let decoder = new StringDecoder('utf8');

  function applyLaunch(launch: ParsedLaunch): void {
    tasks.set(launch.toolUseId, {
      toolUseId: launch.toolUseId,
      taskId: launch.taskId,
      output: resolveTaskOutputPath(sessionFile, launch.outputPath, launch.taskId, opts),
      launchedAt: launch.at,
      status: 'running',
    });
    while (tasks.size > BACKGROUND_TASK_MAX_TRACKED) {
      const oldestKey = tasks.keys().next().value;
      if (oldestKey === undefined) break;
      tasks.delete(oldestKey);
    }
  }

  function applyNotification(note: ParsedNotification): void {
    const task = (note.toolUseId ? tasks.get(note.toolUseId) : undefined)
      ?? (note.taskId ? [...tasks.values()].find((t) => t.taskId === note.taskId) : undefined);
    if (!task) return;

    task.status =
      note.status === 'completed' || note.status === 'failed' || note.status === 'killed'
        ? note.status
        : 'unknown-status';
    // The quoted command can itself contain the text "exit code N"; take the
    // last match, which is always the completion clause's own code.
    const exitCode = note.summary ? [...note.summary.matchAll(EXIT_CODE)].at(-1)?.[1] : undefined;
    task.exitCode = exitCode !== undefined ? Number(exitCode) : undefined;
  }

  return async () => {
    let reset = false;
    let handle;
    try {
      handle = await open(sessionFile, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { tasks: [...tasks.values()], reset };
      throw error;
    }
    try {
      const { size } = await handle.stat();
      if (size < offset) {
        offset = 0;
        started = false;
        discardPartialLine = false;
        remainder = '';
        decoder = new StringDecoder('utf8');
        tasks.clear();
        reset = true;
      }
      if (!started) {
        started = true;
        offset = Math.max(0, size - scanBytes);
        discardPartialLine = offset > 0;
      }

      const buffer = Buffer.alloc(Math.min(SCAN_CHUNK_BYTES, Math.max(size - offset, 0)));
      while (offset < size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
        let decoded = decoder.write(buffer.subarray(0, bytesRead));
        if (discardPartialLine) {
          const newlineIndex = decoded.indexOf('\n');
          if (newlineIndex === -1) {
            decoded = '';
          } else {
            decoded = decoded.slice(newlineIndex + 1);
            discardPartialLine = false;
          }
        }
        const lines = (remainder + decoded).split('\n');
        remainder = lines.pop() ?? '';
        for (const line of lines) {
          if (line.includes('"backgroundOutputPath"')) {
            const launch = parseLaunchRecord(line);
            if (launch) applyLaunch(launch);
          } else if (line.includes(TASK_NOTIFICATION_OPEN)) {
            const note = parseBackgroundTaskNotification(line);
            if (note) applyNotification(note);
          }
        }
      }
    } finally {
      await handle.close();
    }
    return { tasks: [...tasks.values()], reset };
  };
}

interface TailCacheEntry {
  tail: string;
  truncated: boolean;
  /** -1 until the output file has been opened once. */
  size: number;
  mtimeMs: number;
  /** The task reached a final status and its last tail read has already happened. */
  finalRead: boolean;
  /** Carried across calls so a task whose one allowed final read found the file
   * unavailable keeps reporting why, instead of reading as an empty success. */
  unavailable?: 'outside-session' | 'missing';
}

const EMPTY_CACHE_ENTRY: TailCacheEntry = { tail: '', truncated: false, size: -1, mtimeMs: -1, finalRead: false };

function isFinalStatus(status: ScannedBackgroundTask['status']): status is 'completed' | 'failed' | 'killed' {
  return status === 'completed' || status === 'failed' || status === 'killed';
}

/** The wire status for a task: unknown-status always reads as unknown; a running task reads
 * unknown once both its launch and its output have gone quiet past `BACKGROUND_TASK_IDLE_MS`;
 * a final status passes through unchanged. */
export function backgroundTaskWireStatus(
  task: Pick<ScannedBackgroundTask, 'status' | 'launchedAt'>,
  outputMtimeMs: number,
  nowMs: number,
): BackgroundTaskOutput['status'] {
  if (task.status === 'unknown-status') return 'unknown';
  if (task.status === 'running') {
    const lastActivity = Math.max(task.launchedAt, outputMtimeMs >= 0 ? outputMtimeMs : task.launchedAt);
    return nowMs - lastActivity > BACKGROUND_TASK_IDLE_MS ? 'unknown' : 'running';
  }
  return task.status;
}

/** Reads (or reuses) a task's output tail and builds its wire representation. */
async function buildBackgroundTaskOutput(
  task: ScannedBackgroundTask,
  prev: TailCacheEntry | undefined,
  now: () => number,
): Promise<{ output: BackgroundTaskOutput; cacheEntry: TailCacheEntry }> {
  let cacheEntry = prev ?? EMPTY_CACHE_ENTRY;
  const final = isFinalStatus(task.status);

  if (task.output === null) {
    cacheEntry = { ...cacheEntry, tail: '', truncated: false, size: 0, unavailable: 'outside-session' };
  } else if (final && cacheEntry.finalRead) {
    // Already read its last (and only allowed) tail; reuse its cached result,
    // unavailable reason included, rather than reopening a finished task's file.
  } else {
    const opened = await openTaskOutput(task.output.path, task.output.root);
    if (opened.kind === 'unavailable') {
      cacheEntry = { ...cacheEntry, tail: '', truncated: false, size: 0, unavailable: opened.reason };
    } else {
      try {
        const unchanged = opened.size === cacheEntry.size && opened.mtimeMs === cacheEntry.mtimeMs;
        const { tail, truncated } = unchanged ? cacheEntry : await readTaskOutputTail(opened.handle, opened.size);
        cacheEntry = { ...cacheEntry, tail, truncated, size: opened.size, mtimeMs: opened.mtimeMs, unavailable: undefined };
      } finally {
        await opened.handle.close();
      }
    }
    if (final) cacheEntry = { ...cacheEntry, finalRead: true };
  }

  const status = backgroundTaskWireStatus(task, cacheEntry.mtimeMs, now());

  const output: BackgroundTaskOutput = {
    toolUseId: task.toolUseId,
    taskId: task.taskId,
    status,
    launchedAt: new Date(task.launchedAt).toISOString(),
    tail: cacheEntry.tail,
    outputBytes: Math.max(cacheEntry.size, 0),
    truncated: cacheEntry.truncated,
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(cacheEntry.unavailable ? { unavailable: cacheEntry.unavailable } : {}),
  };
  return { output, cacheEntry };
}

export interface BackgroundTaskPoller {
  refresh: () => Promise<void>;
  /** Forces the next refresh to resend every currently tracked task, even one
   * whose wire value has not changed. Use right after a watcher-driven reset
   * snapshot: the poller's own periodic scan can independently reach the same
   * reset first and resend tasks before that snapshot does, so by the time the
   * snapshot clears the frontend's cache, a plain `refresh()` finds everything
   * unchanged (matching `lastEmitted`) and sends nothing to restore it. */
  forceReplay: () => Promise<void>;
  stop: () => void;
}

interface BackgroundSubscriber {
  emit: (event: ConversationEvent) => void;
  lastEmitted: Map<string, string>;
  /** Resend every tracked task on the next run (a joiner, a forceReplay, or a transcript reset). */
  forceNext: boolean;
}

interface SharedBackgroundPoller {
  subscribers: Set<BackgroundSubscriber>;
  interval: ReturnType<typeof setInterval>;
  refresh: () => Promise<void>;
}

/** PAN-6440: one poller per transcript, shared by every open view of it. */
const sharedBackgroundPollers = new Map<string, SharedBackgroundPoller>();

/** Test seam: stop every shared poller and forget them. */
export function _resetSharedBackgroundPollersForTests(): void {
  for (const poller of sharedBackgroundPollers.values()) clearInterval(poller.interval);
  sharedBackgroundPollers.clear();
}

function createSharedBackgroundPoller(
  sessionFile: string,
  opts?: TaskOutputPathOptions & { now?: () => number; scanBytes?: number },
): SharedBackgroundPoller {
  const now = opts?.now ?? Date.now;
  const scan = createBackgroundTaskScanner(sessionFile, opts);
  let tailCache = new Map<string, TailCacheEntry>();
  let chain = Promise.resolve();
  let queued: Promise<void> | null = null;

  const run = async (poller: SharedBackgroundPoller): Promise<void> => {
    if (poller.subscribers.size === 0) return;
    const { tasks, reset } = await scan();
    if (poller.subscribers.size === 0) return;
    if (reset) {
      tailCache = new Map();
      for (const subscriber of poller.subscribers) subscriber.forceNext = true;
    }

    // Each task's output is built once for every subscriber. Nothing is committed until the
    // whole batch is built: a task that throws midway (an unexpected openTaskOutput error, say)
    // must not leave an earlier task recorded as sent when no emit ran for it.
    const built: Array<{ output: BackgroundTaskOutput; serialized: string }> = [];
    const nextTailCache = new Map<string, TailCacheEntry>();
    for (const task of tasks) {
      const { output, cacheEntry } = await buildBackgroundTaskOutput(task, tailCache.get(task.toolUseId), now);
      nextTailCache.set(task.toolUseId, cacheEntry);
      built.push({ output, serialized: JSON.stringify(output) });
    }
    tailCache = nextTailCache;

    for (const subscriber of poller.subscribers) {
      const changed: BackgroundTaskOutput[] = [];
      const staged = new Map<string, string>();
      for (const { output, serialized } of built) {
        if (subscriber.forceNext || serialized !== subscriber.lastEmitted.get(output.toolUseId)) changed.push(output);
        staged.set(output.toolUseId, serialized);
      }
      subscriber.lastEmitted = staged;
      subscriber.forceNext = false;
      if (changed.length > 0) subscriber.emit({ kind: 'backgroundTasks', tasks: changed });
    }
  };

  const poller: SharedBackgroundPoller = {
    subscribers: new Set(),
    interval: setInterval(() => void poller.refresh(), BACKGROUND_TASK_POLL_MS),
    // Runs are chained one at a time, and at most one run waits queued: a refresh while one is
    // queued returns that run, so N tabs reacting to one change cause at most one extra scan.
    refresh: () => {
      if (queued) return queued;
      const next: Promise<void> = chain.then(() => {
        if (queued === next) queued = null;
        return run(poller);
      }).catch((error) => {
        console.warn(`[conversation-background-tasks] Failed to refresh ${sessionFile}:`, error);
      });
      queued = next;
      chain = next;
      return next;
    },
  };
  return poller;
}

/**
 * Polls a session transcript every `BACKGROUND_TASK_POLL_MS` for background Bash
 * tasks and their output tails, emitting `backgroundTasks` events for tasks whose
 * wire value changed. Starts its first refresh without awaiting it, so output-file
 * I/O never delays the caller.
 *
 * PAN-6440: callers on the same `sessionFile` share one poller, so the transcript is
 * scanned and each output built once for all of them. The first subscriber's `opts`
 * create the poller; a later subscriber's `opts` are ignored (production passes none).
 * A joiner is sent every tracked task on the next run without disturbing the others.
 */
export async function startBackgroundTaskPolling(
  sessionFile: string,
  emit: (event: ConversationEvent) => void,
  opts?: TaskOutputPathOptions & { now?: () => number; scanBytes?: number },
): Promise<BackgroundTaskPoller> {
  // Join synchronously, before any await: a dashboard reload resubscribes every tab in one tick.
  const existing = sharedBackgroundPollers.get(sessionFile);
  const poller = existing ?? createSharedBackgroundPoller(sessionFile, opts);
  const subscriber: BackgroundSubscriber = { emit, lastEmitted: new Map(), forceNext: existing !== undefined };
  poller.subscribers.add(subscriber);
  if (!existing) sharedBackgroundPollers.set(sessionFile, poller);
  void poller.refresh();
  return {
    refresh: () => poller.refresh(),
    forceReplay: () => {
      subscriber.forceNext = true;
      return poller.refresh();
    },
    stop: () => {
      if (!poller.subscribers.delete(subscriber)) return;
      if (poller.subscribers.size > 0) return;
      clearInterval(poller.interval);
      if (sharedBackgroundPollers.get(sessionFile) === poller) sharedBackgroundPollers.delete(sessionFile);
    },
  };
}
