/**
 * PAN-6522: read customer feedback sources into bounded in-memory entries (PRD D-2).
 *
 * Role: turn one configured source into at most {@link MAX_SOURCE_ENTRIES}
 * entries for a preview or an import. Raw entry text lives in memory only:
 * the service redacts it with `redactFeedbackExcerpt` before anything is
 * stored or returned, and this module never logs it (NFR-4).
 *
 * - `file`: a JSON Lines export of at most 2 MiB. `~/` resolves against the
 *   home directory, a relative path against the project path. Each line is
 *   `{ id, text, created_at?, url?, consent? }`; a line that does not parse or
 *   breaks a rule is skipped and only its 1-based number is reported.
 * - `tracker`: open issues with one label in a GitHub repository or a Linear
 *   team, listed under a 30-second deadline.
 *
 * Failures come back as reason codes only. An error's message can carry a
 * token or a URL, so it is never returned and never logged.
 */

import { open as fsOpen, stat as fsStat } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Effect } from 'effect';
import { createTracker as liveCreateTracker, type TrackerConfig } from '../../../lib/tracker/factory.js';
import type { Issue, IssueTracker } from '../../../lib/tracker/interface.js';
import { FEEDBACK_TEXT_MAX, type ResolvedFeedbackSource } from '../../../lib/cloister/factory-signals-model.js';

export const MAX_SOURCE_ENTRIES = 200;
export const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024;

const MAX_EXTERNAL_ID_CHARS = 128;
const TRACKER_TIMEOUT = '30 seconds';

export interface SourceEntry { externalId: string; text: string; url: string | null; receivedAt: string | null; consent: boolean | null }

export type SourceRead =
  | { status: 'ok'; entries: SourceEntry[]; invalidLines: number[]; truncated: boolean }
  | { status: 'unavailable'; reason: 'source-missing' | 'source-too-large' | 'source-unreadable' | 'tracker-auth' | 'tracker-unavailable' };

export interface SourceReadDeps {
  stat(path: string): Promise<{ isFile(): boolean; size: number }>;
  /** The file as UTF-8, or null when it holds more than `maxBytes` bytes; never reads past `maxBytes + 1`. */
  readFile(path: string, maxBytes: number): Promise<string | null>;
  homedir(): string;
  createTracker(config: TrackerConfig): IssueTracker;
}

/** Read at most `maxBytes + 1` bytes, so a file that grew after `stat` is never buffered whole. */
async function readBounded(path: string, maxBytes: number): Promise<string | null> {
  const handle = await fsOpen(path, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return filled > maxBytes ? null : buffer.subarray(0, filled).toString('utf8');
  } finally {
    await handle.close();
  }
}

const liveDeps: SourceReadDeps = {
  stat: (path) => fsStat(path),
  readFile: readBounded,
  homedir: osHomedir,
  createTracker: liveCreateTracker,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function httpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function parseLine(line: string): SourceEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { id, text, created_at: createdAt, url, consent } = parsed;
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > MAX_EXTERNAL_ID_CHARS) return null;
  if (typeof text !== 'string' || text.trim().length === 0) return null;
  let receivedAt: string | null = null;
  if (createdAt !== undefined) {
    if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) return null;
    receivedAt = new Date(Date.parse(createdAt)).toISOString();
  }
  if (url !== undefined && (typeof url !== 'string' || !httpUrl(url))) return null;
  if (consent !== undefined && typeof consent !== 'boolean') return null;
  return {
    externalId: id,
    text: text.slice(0, FEEDBACK_TEXT_MAX),
    url: typeof url === 'string' ? url : null,
    receivedAt,
    consent: typeof consent === 'boolean' ? consent : null,
  };
}

/**
 * Parse a JSON Lines export (pure). Keeps the first 200 valid entries in file
 * order and sets `truncated` when another valid entry follows. A bad line, or
 * a later line repeating an earlier `id`, goes into `invalidLines` by number.
 */
export function parseFileSource(content: string): { entries: SourceEntry[]; invalidLines: number[]; truncated: boolean } {
  const entries: SourceEntry[] = [];
  const invalidLines: number[] = [];
  const seen = new Set<string>();
  const lines = content.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.trim().length === 0) continue;
    const entry = parseLine(line);
    if (!entry || seen.has(entry.externalId)) {
      invalidLines.push(index + 1);
      continue;
    }
    if (entries.length >= MAX_SOURCE_ENTRIES) return { entries, invalidLines, truncated: true };
    seen.add(entry.externalId);
    entries.push(entry);
  }
  return { entries, invalidLines, truncated: false };
}

function resolveSourcePath(path: string, projectPath: string, home: string): string {
  if (path === '~') return home;
  if (path.startsWith('~/')) return join(home, path.slice(2));
  return isAbsolute(path) ? path : join(projectPath, path);
}

function isErrno(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

async function readFileSource(path: string, projectPath: string, deps: SourceReadDeps): Promise<SourceRead> {
  const file = resolveSourcePath(path, projectPath, deps.homedir());
  let info: { isFile(): boolean; size: number };
  try {
    info = await deps.stat(file);
  } catch (error) {
    return { status: 'unavailable', reason: isErrno(error, 'ENOENT') ? 'source-missing' : 'source-unreadable' };
  }
  if (!info.isFile() || info.size > MAX_SOURCE_FILE_BYTES) return { status: 'unavailable', reason: 'source-too-large' };
  let content: string | null;
  try {
    content = await deps.readFile(file, MAX_SOURCE_FILE_BYTES);
  } catch {
    return { status: 'unavailable', reason: 'source-unreadable' };
  }
  if (content === null) return { status: 'unavailable', reason: 'source-too-large' };
  return { status: 'ok', ...parseFileSource(content) };
}

function trackerConfigFor(source: ResolvedFeedbackSource): TrackerConfig | null {
  if (source.tracker === 'github' && source.owner && source.repo) return { type: 'github', owner: source.owner, repo: source.repo };
  if (source.tracker === 'linear' && source.team) return { type: 'linear', team: source.team };
  return null;
}

function isTrackerAuthError(error: unknown): boolean {
  return isRecord(error) && error._tag === 'TrackerAuthError';
}

function entryFromIssue(issue: Issue): SourceEntry {
  return {
    externalId: issue.ref,
    text: `${issue.title}\n\n${issue.description ?? ''}`.slice(0, FEEDBACK_TEXT_MAX),
    url: issue.url || null,
    receivedAt: issue.createdAt || null,
    consent: null,
  };
}

async function readTrackerSource(source: ResolvedFeedbackSource, deps: SourceReadDeps): Promise<SourceRead> {
  const config = trackerConfigFor(source);
  if (!config || !source.trackerLabel) return { status: 'unavailable', reason: 'tracker-unavailable' };
  let tracker: IssueTracker;
  try {
    tracker = deps.createTracker(config);
  } catch (error) {
    return { status: 'unavailable', reason: isTrackerAuthError(error) ? 'tracker-auth' : 'tracker-unavailable' };
  }
  const label = source.trackerLabel;
  const listed = await Effect.runPromise(
    Effect.suspend(() => tracker.listIssues({ labels: [label], limit: MAX_SOURCE_ENTRIES })).pipe(
      Effect.timeout(TRACKER_TIMEOUT),
      Effect.map((issues): { ok: true; issues: Issue[] } | { ok: false; auth: boolean } => ({ ok: true, issues })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, auth: isTrackerAuthError(error) })),
    ),
  ).catch(() => ({ ok: false as const, auth: false }));
  if (!listed.ok) return { status: 'unavailable', reason: listed.auth ? 'tracker-auth' : 'tracker-unavailable' };
  return {
    status: 'ok',
    entries: listed.issues.slice(0, MAX_SOURCE_ENTRIES).map(entryFromIssue),
    invalidLines: [],
    truncated: listed.issues.length > MAX_SOURCE_ENTRIES,
  };
}

/** Read one configured source (D-2). Manual and invalid sources are never read. */
export async function readSourceEntries(
  source: ResolvedFeedbackSource,
  projectPath: string,
  deps: Partial<SourceReadDeps> = {},
): Promise<SourceRead> {
  const resolved: SourceReadDeps = { ...liveDeps, ...deps };
  if (!source.valid) return { status: 'unavailable', reason: 'source-unreadable' };
  if (source.kind === 'file' && source.path) return readFileSource(source.path, projectPath, resolved);
  if (source.kind === 'tracker') return readTrackerSource(source, resolved);
  return { status: 'unavailable', reason: 'source-unreadable' };
}
