/**
 * Transcript tiers for Edit from here and Fork from here (PAN-5852 D-8, D-9).
 *
 * The transcript-copy tier copies a harness transcript up to (not including) the cut
 * row into a NEW file and resumes it. The source JSONL is opened read-only and never
 * written: history is never truncated or deleted (D-2, "JSONL session files are
 * sacred").
 */
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { sanitizeEntryForPlainFork, type JsonlEntry } from './session-fork.js';

type JsonRecord = Record<string, unknown>;

/** Reads `path` line by line without loading it whole; the file is opened read-only. */
async function* readLines(path: string): AsyncGenerator<string> {
  const lines = createInterface({ input: createReadStream(path, { encoding: 'utf-8', flags: 'r' }), crlfDelay: Infinity });
  try {
    for await (const line of lines) yield line;
  } finally {
    lines.close();
  }
}

function parseLine(line: string): JsonRecord | null {
  if (!line.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as JsonRecord) : null;
  } catch {
    return null;
  }
}

/** The cut row is not in the transcript: the parse and the file disagree, so nothing is written. */
export class RewindCutNotFoundError extends Error {
  constructor(readonly cutId: string, readonly path: string) {
    super(`Message ${cutId} is not in the transcript ${path}`);
    this.name = 'RewindCutNotFoundError';
  }
}

/**
 * D-8: copies a Claude Code session JSONL to `dest`, stopping at the line whose
 * `uuid === cutUuid` (that line and every later one are dropped). Each kept line goes
 * through the plain-fork sanitizer. `keptConversational` counts the kept `user` and
 * `assistant` entries; zero means the cut is the first message and the caller resumes
 * fresh instead of using the file.
 */
export async function copyClaudeSessionBefore(src: string, dest: string, cutUuid: string): Promise<{ keptConversational: number }> {
  const kept: string[] = [];
  let keptConversational = 0;
  let found = false;
  for await (const line of readLines(src)) {
    const entry = parseLine(line);
    if (entry && entry['uuid'] === cutUuid) {
      found = true;
      break;
    }
    if (!entry) {
      if (line.trim()) kept.push(line);
      continue;
    }
    if (entry['type'] === 'user' || entry['type'] === 'assistant') keptConversational += 1;
    kept.push(JSON.stringify(sanitizeEntryForPlainFork(entry as JsonlEntry)));
  }
  if (!found) throw new RewindCutNotFoundError(cutUuid, src);
  // `dest` is a freshly reserved path that the caller owns; a recovered fork may write it again.
  await writeFile(dest, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf-8');
  return { keptConversational };
}

/** `2026-11-14T03:59:10.465Z` → `2026-11-14T03-59-10-465Z`, Pi's session file-name stamp. */
function piFileStamp(iso: string): string {
  return iso.replace(/[:.]/g, '-');
}

function isPiConversational(entry: JsonRecord): boolean {
  if (entry['type'] !== 'message') return false;
  const message = entry['message'];
  const role = message && typeof message === 'object' ? (message as JsonRecord)['role'] : undefined;
  return role === 'user' || role === 'assistant';
}

/**
 * D-9: writes a new Pi session under `destDir`: the source header with a new `id` and
 * the current timestamp, then every entry line before the one whose `id === cutEntryId`
 * (every entry when `cutEntryId` is null, for a fork through the last turn). The file
 * name follows the source pattern, `<ISO stamp>_<newId>.jsonl`.
 */
export async function copyPiSessionBefore(
  src: string,
  destDir: string,
  cutEntryId: string | null,
): Promise<{ sessionId: string; sessionFile: string; keptConversational: number }> {
  const sessionId = randomUUID();
  const now = new Date().toISOString();
  const kept: string[] = [];
  let keptConversational = 0;
  let header: JsonRecord | null = null;
  let found = cutEntryId === null;
  for await (const line of readLines(src)) {
    const entry = parseLine(line);
    if (!header) {
      if (!entry || entry['type'] !== 'session') throw new Error(`Pi transcript ${src} does not start with a session header`);
      header = entry;
      continue;
    }
    if (cutEntryId !== null && entry && entry['id'] === cutEntryId) {
      found = true;
      break;
    }
    if (!line.trim()) continue;
    if (entry && isPiConversational(entry)) keptConversational += 1;
    kept.push(line);
  }
  if (!header) throw new Error(`Pi transcript ${src} is empty`);
  if (!found) throw new RewindCutNotFoundError(cutEntryId!, src);
  await mkdir(destDir, { recursive: true });
  const sessionFile = join(destDir, `${piFileStamp(now)}_${sessionId}.jsonl`);
  const lines = [JSON.stringify({ ...header, id: sessionId, timestamp: now }), ...kept];
  await writeFile(sessionFile, `${lines.join('\n')}\n`, { encoding: 'utf-8', flag: 'wx' });
  return { sessionId, sessionFile, keptConversational };
}
