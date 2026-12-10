/**
 * PAN-6386: scans a Claude Code session transcript for background Bash task
 * launch records and their later `<task-notification>` records.
 */
import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

import { resolveTaskOutputPath, type TaskOutputPathOptions } from './task-output-path.js';

export const BACKGROUND_TASK_SCAN_BYTES = 8 * 1024 * 1024;
export const BACKGROUND_TASK_MAX_TRACKED = 20;

const SCAN_CHUNK_BYTES = 1024 * 1024;
const TASK_NOTIFICATION_OPEN = '<task-notification>';
const TASK_ID_TAG = /<task-id>([^<]*)<\/task-id>/;
const TOOL_USE_ID_TAG = /<tool-use-id>([^<]*)<\/tool-use-id>/;
const STATUS_TAG = /<status>([^<]*)<\/status>/;
const SUMMARY_TAG = /<summary>([^<]*)<\/summary>/;
const EXIT_CODE = /exit code (\d+)/;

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
function parseBackgroundTaskNotification(line: string): ParsedNotification | null {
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
    const exitCode = note.summary ? EXIT_CODE.exec(note.summary)?.[1] : undefined;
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
