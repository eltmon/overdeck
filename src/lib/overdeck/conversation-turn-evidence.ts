/**
 * Git-derived file evidence for conversation turns (PAN-6022 WI-6).
 *
 * A turn is credited only when strict begin/end snapshots bracket all of its
 * activity. Every uncached pair is diffed in one `diff-tree --stdin` process,
 * limited to the conversation's cwd subtree. Edit records do not define the
 * diff; they only resolve ownership when sibling conversations overlap.
 *
 * This module is best effort. Snapshot listing and diff failures return no
 * evidence and never escape to the dashboard server.
 *
 * The snapshot ref listing is memoized per `(cwd, tmuxSession)` (PAN-6185)
 * until the snapshot generation changes, the transcript's last turn window
 * changes, or 5 min pass. A transcript with no turn windows lists nothing.
 */
import { execFile } from 'node:child_process';
import { basename, isAbsolute, relative } from 'node:path';
import { promisify } from 'node:util';

import type { WorkLogEntry } from '@overdeck/contracts';

import { gitEnvForFolder } from '../git/folder-git.js';
import { listTurnSnapshots, turnSnapshotGeneration, type TurnSnapshot } from '../conversations/turn-snapshots.js';
import { editEntryPath } from './conversation-change-edit-entry.js';
import type { ConversationDiffParseResult } from './conversation-diffs.js';
import { messagesInTimeOrder } from './conversation-turn-index.js';
import { conversationWork } from '../conversation-work.js';

const execFileAsync = promisify(execFile);
const OBJECT_ID_LINE_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TURN_EVIDENCE_CACHE_MAX = 512;
const SNAPSHOT_LIST_TTL_MS = 300_000;
const SNAPSHOT_LIST_CACHE_MAX = 512;
const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'exec_command',
  'local_shell',
  'run_terminal_cmd',
  'terminal',
  'execute',
]);

export interface TurnEvidenceFile {
  turnIds: Set<string>;
  writtenLines: Set<string>;
  removedLines: Set<string>;
  binary: boolean;
}

export interface TurnWindow {
  anchorId: string;
  assistantIds: string[];
  firstActivityMs: number;
  lastActivityMs: number;
}

export interface PairedTurnSnapshots {
  window: TurnWindow;
  begin: TurnSnapshot;
  end: TurnSnapshot;
}

type DiffFiles = Map<string, Omit<TurnEvidenceFile, 'turnIds'>>;

const diffCache = new Map<string, DiffFiles>();

function parsedTime(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function sortTime(value: string): number {
  return parsedTime(value) ?? 0;
}

interface TimedWork {
  /** Times of the entries with a valid date, ascending. */
  times: number[];
  entries: WorkLogEntry[];
}
const timedWork = new WeakMap<ConversationDiffParseResult['workLog'], TimedWork>();

/** The work entries by time, sorted once per work log, so a window reads only its own entries (PAN-7161). */
function workByTime(workLog: ConversationDiffParseResult['workLog']): TimedWork {
  let work = timedWork.get(workLog);
  if (!work) {
    const timed = workLog.flatMap((entry) => {
      const time = parsedTime(entry.createdAt);
      return time === null ? [] : [{ entry, time }];
    }).sort((a, b) => a.time - b.time);
    work = { times: timed.map(({ time }) => time), entries: timed.map(({ entry }) => entry) };
    timedWork.set(workLog, work);
  }
  return work;
}

/** The index of the first time at or after `at`. */
function firstAtOrAfter(times: readonly number[], at: number): number {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (times[middle]! < at) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** User-turn-compatible assistant groups with the activity bounds used for snapshot pairing. */
export function turnWindows(parsed: ConversationDiffParseResult): TurnWindow[] {
  const sorted = messagesInTimeOrder(parsed.messages);
  const groups: Array<{
    startMs: number;
    endMs: number;
    assistants: ConversationDiffParseResult['messages'];
  }> = [];
  let startMs = Number.NEGATIVE_INFINITY;
  let assistants: ConversationDiffParseResult['messages'] = [];

  const close = (endMs: number): void => {
    groups.push({ startMs, endMs, assistants });
    assistants = [];
  };

  for (const message of sorted) {
    if (message.role === 'user') {
      const nextStart = sortTime(message.createdAt);
      close(nextStart);
      startMs = nextStart;
    } else if (message.role === 'assistant') {
      assistants.push(message);
    }
  }
  close(Number.POSITIVE_INFINITY);

  const { times } = workByTime(parsed.workLog);
  const windows: TurnWindow[] = [];

  for (const group of groups) {
    if (group.assistants.length === 0) continue;
    const firstActivity: number[] = [];
    const lastActivity: number[] = [];
    for (const message of group.assistants) {
      const created = parsedTime(message.createdAt);
      const completed = parsedTime(message.completedAt);
      if (created !== null) {
        firstActivity.push(created);
        lastActivity.push(created);
      }
      if (completed !== null) lastActivity.push(completed);
    }
    // The work of this turn is times[from, to): only its first and last time matter.
    const from = firstAtOrAfter(times, group.startMs);
    const to = firstAtOrAfter(times, group.endMs);
    if (from < to) {
      firstActivity.push(times[from]!);
      lastActivity.push(times[to - 1]!);
    }
    if (firstActivity.length === 0) continue;
    const assistantIds = group.assistants.map((message) => message.id);
    windows.push({
      anchorId: assistantIds[assistantIds.length - 1]!,
      assistantIds,
      firstActivityMs: Math.min(...firstActivity),
      lastActivityMs: Math.max(...lastActivity),
    });
  }
  return windows;
}

/** Strict begin/end pairs: neither a previous end nor the next begin can stand in for a boundary. */
export function pairTurnSnapshots(windows: TurnWindow[], snapshots: TurnSnapshot[]): PairedTurnSnapshots[] {
  const pairs: PairedTurnSnapshots[] = [];
  for (let index = 0; index < windows.length; index += 1) {
    const window = windows[index]!;
    const previous = windows[index - 1];
    const next = windows[index + 1];
    let begin: TurnSnapshot | undefined;
    let end: TurnSnapshot | undefined;
    for (const snapshot of snapshots) {
      if (
        snapshot.kind === 'begin'
        && snapshot.capturedAtMs <= window.firstActivityMs
        && (!previous || snapshot.capturedAtMs >= previous.lastActivityMs)
        && (!begin || snapshot.capturedAtMs > begin.capturedAtMs)
      ) begin = snapshot;
      if (
        snapshot.kind === 'end'
        && snapshot.capturedAtMs >= window.lastActivityMs
        && (!next || snapshot.capturedAtMs <= next.firstActivityMs)
        && (!end || snapshot.capturedAtMs < end.capturedAtMs)
      ) end = snapshot;
    }
    if (begin && end) pairs.push({ window, begin, end });
  }
  return pairs;
}

function cacheKey(pair: PairedTurnSnapshots, pathspec: string): string {
  return `${pair.begin.sha}:${pair.end.sha}:${pathspec}`;
}

function cacheGet(key: string): DiffFiles | undefined {
  const hit = diffCache.get(key);
  if (!hit) return undefined;
  diffCache.delete(key);
  diffCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, files: DiffFiles): void {
  diffCache.delete(key);
  diffCache.set(key, files);
  if (diffCache.size > TURN_EVIDENCE_CACHE_MAX) {
    const oldest = diffCache.keys().next().value;
    if (oldest !== undefined) diffCache.delete(oldest);
  }
}

interface SnapshotListEntry {
  generation: number;
  transcriptMark: string;
  at: number;
  value: Promise<TurnSnapshot[]>;
}

const snapshotListCache = new Map<string, SnapshotListEntry>();

/**
 * `listTurnSnapshots`, reused while the snapshot generation and the
 * transcript's last turn window are unchanged, for at most 5 min. In-process
 * writers bump the generation; a snapshot another process wrote arrives with
 * new transcript activity, which changes the mark. A rejected listing is
 * dropped, so the next call retries.
 */
function listTurnSnapshotsMemo(cwd: string, tmuxSession: string, windows: readonly TurnWindow[]): Promise<TurnSnapshot[]> {
  const key = `${cwd}\0${tmuxSession}`;
  const last = windows[windows.length - 1];
  const transcriptMark = last ? `${windows.length}:${last.anchorId}:${last.lastActivityMs}` : '0';
  const generation = turnSnapshotGeneration(tmuxSession);
  const now = Date.now();
  const hit = snapshotListCache.get(key);
  if (hit && hit.generation === generation && hit.transcriptMark === transcriptMark && now - hit.at < SNAPSHOT_LIST_TTL_MS) {
    return hit.value;
  }
  const entry: SnapshotListEntry = { generation, transcriptMark, at: now, value: listTurnSnapshots(cwd, tmuxSession) };
  entry.value.catch(() => {
    if (snapshotListCache.get(key) === entry) snapshotListCache.delete(key);
  });
  snapshotListCache.delete(key);
  snapshotListCache.set(key, entry);
  if (snapshotListCache.size > SNAPSHOT_LIST_CACHE_MAX) {
    const oldest = snapshotListCache.keys().next().value;
    if (oldest !== undefined) snapshotListCache.delete(oldest);
  }
  return entry.value;
}

/** Test hook: forget immutable snapshot-pair diffs and the snapshot listing memo. */
export function resetTurnEvidenceCacheForTests(): void {
  diffCache.clear();
  snapshotListCache.clear();
}

function emptyDiffFile(): Omit<TurnEvidenceFile, 'turnIds'> {
  return { writtenLines: new Set(), removedLines: new Set(), binary: false };
}

function parseDiffBlocks(
  stdout: string,
  pairs: ReadonlyArray<{ key: string; pair: PairedTurnSnapshots }>,
): Map<string, DiffFiles> {
  const byKey = new Map<string, DiffFiles>(pairs.map(({ key }) => [key, new Map()]));
  let cursor = 0;
  let current: DiffFiles | null = null;
  let currentFile: Omit<TurnEvidenceFile, 'turnIds'> | null = null;
  let inHunk = false;

  for (const line of stdout.split('\n')) {
    if (OBJECT_ID_LINE_RE.test(line)) {
      let found = cursor;
      while (found < pairs.length && pairs[found]!.pair.end.sha !== line) found += 1;
      if (found < pairs.length) {
        current = byKey.get(pairs[found]!.key)!;
        cursor = found + 1;
      } else {
        current = null;
      }
      currentFile = null;
      inHunk = false;
      continue;
    }
    if (!current) continue;
    const header = /^diff --git a\/(.*) b\/\1$/.exec(line);
    if (header) {
      currentFile = emptyDiffFile();
      current.set(header[1]!, currentFile);
      inHunk = false;
      continue;
    }
    if (!currentFile) continue;
    if (line.startsWith('Binary files ')) {
      currentFile.binary = true;
      continue;
    }
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      const text = line.slice(1).trim();
      if (text !== '') currentFile.writtenLines.add(text);
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      const text = line.slice(1).trim();
      if (text !== '') currentFile.removedLines.add(text);
    }
  }
  return byKey;
}

async function diffUncachedPairs(
  repoRoot: string,
  pathspec: string,
  pairs: ReadonlyArray<{ key: string; pair: PairedTurnSnapshots }>,
): Promise<Map<string, DiffFiles> | null> {
  if (pairs.length === 0) return new Map();
  try {
    const args = [
      '-c', 'core.quotePath=false',
      'diff-tree', '--stdin', '--always', '-r', '-p', '-U0', '--no-color', '--no-renames', '--no-ext-diff',
      ...(pathspec === '' ? [] : ['--', pathspec]),
    ];
    const input = `${pairs.map(({ pair }) => `${pair.end.sha} ${pair.begin.sha}`).join('\n')}\n`;
    const env = await gitEnvForFolder(repoRoot);
    const run = execFileAsync('git', args, { cwd: repoRoot, ...(env ? { env } : {}), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    run.child?.stdin?.end(input);
    return parseDiffBlocks((await run).stdout, pairs);
  } catch {
    return null;
  }
}

function repoPath(absPath: string, repoRoot: string): string | null {
  const rel = relative(repoRoot, absPath);
  return rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel) ? null : rel;
}

/** The entries from `beginMs` to `endMs`, both included. */
function workInWindow(parsed: ConversationDiffParseResult, beginMs: number, endMs: number): WorkLogEntry[] {
  const { times, entries } = workByTime(parsed.workLog);
  const from = firstAtOrAfter(times, beginMs);
  let to = from;
  while (to < times.length && times[to]! <= endMs) to += 1;
  return entries.slice(from, to);
}

function entryEditPath(entry: WorkLogEntry, cwd: string, repoRoot: string): string | null {
  const path = editEntryPath(entry, cwd);
  return path ? repoPath(path, repoRoot) : null;
}

function ownEditInWindow(
  parsed: ConversationDiffParseResult,
  path: string,
  cwd: string,
  repoRoot: string,
  beginMs: number,
  endMs: number,
): boolean {
  return workInWindow(parsed, beginMs, endMs).some((entry) => entryEditPath(entry, cwd, repoRoot) === path);
}

function siblingClaimsWindow(
  others: ReadonlyArray<{ name: string; parsed: ConversationDiffParseResult }>,
  path: string,
  cwd: string,
  repoRoot: string,
  beginMs: number,
  endMs: number,
): boolean {
  const filename = basename(path);
  return others.some(({ parsed }) => workInWindow(parsed, beginMs, endMs).some((entry) => {
    if (entryEditPath(entry, cwd, repoRoot) === path) return true;
    const tool = (entry.toolTitle ?? entry.label).toLowerCase();
    return SHELL_TOOL_NAMES.has(tool) && JSON.stringify(entry.toolInput ?? {}).includes(filename);
  }));
}

function resultFile(result: Map<string, TurnEvidenceFile>, path: string): TurnEvidenceFile {
  let file = result.get(path);
  if (!file) {
    file = { turnIds: new Set(), writtenLines: new Set(), removedLines: new Set(), binary: false };
    result.set(path, file);
  }
  return file;
}

/** Git-derived turn evidence, with conservative sibling ownership exclusion. Never throws. */
export async function conversationTurnEvidence(input: {
  repoRoot: string;
  cwd: string;
  tmuxSession: string;
  parsed: ConversationDiffParseResult;
  others: ReadonlyArray<{ name: string; parsed: ConversationDiffParseResult }>;
}): Promise<Map<string, TurnEvidenceFile>> {
  try {
    const windows = conversationWork('turnWindows', input.parsed, () => turnWindows(input.parsed));
    // No turn windows pair with nothing, so the refs need not be listed.
    if (windows.length === 0) return new Map();
    const snapshots = await listTurnSnapshotsMemo(input.cwd, input.tmuxSession, windows);
    const pairs = conversationWork('pairTurnSnapshots', input.parsed, () => pairTurnSnapshots(windows, snapshots));
    if (pairs.length === 0) return new Map();
    const pathspec = relative(input.repoRoot, input.cwd);
    const filesByKey = new Map<string, DiffFiles>();
    const uncached: Array<{ key: string; pair: PairedTurnSnapshots }> = [];
    const pendingKeys = new Set<string>();

    for (const pair of pairs) {
      const key = cacheKey(pair, pathspec);
      const hit = cacheGet(key);
      if (hit) filesByKey.set(key, hit);
      else if (!pendingKeys.has(key)) {
        pendingKeys.add(key);
        uncached.push({ key, pair });
      }
    }

    const diffed = await diffUncachedPairs(input.repoRoot, pathspec, uncached);
    if (diffed === null) return new Map();
    for (const { key } of uncached) {
      const files = diffed.get(key) ?? new Map();
      cacheSet(key, files);
      filesByKey.set(key, files);
    }

    const result = new Map<string, TurnEvidenceFile>();
    for (const pair of pairs) {
      const files = filesByKey.get(cacheKey(pair, pathspec));
      if (!files) continue;
      for (const [path, diff] of files) {
        const ownEdit = ownEditInWindow(
          input.parsed, path, input.cwd, input.repoRoot, pair.begin.capturedAtMs, pair.end.capturedAtMs,
        );
        if (!ownEdit && siblingClaimsWindow(
          input.others, path, input.cwd, input.repoRoot, pair.begin.capturedAtMs, pair.end.capturedAtMs,
        )) continue;
        const file = resultFile(result, path);
        file.turnIds.add(pair.window.anchorId);
        for (const line of diff.writtenLines) file.writtenLines.add(line);
        for (const line of diff.removedLines) file.removedLines.add(line);
        file.binary ||= diff.binary;
      }
    }
    return result;
  } catch {
    return new Map();
  }
}
