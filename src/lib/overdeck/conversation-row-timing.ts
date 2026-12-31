/**
 * Row timing helpers for the conversation lifecycle passes (PAN-5804).
 *
 * The boot repair dates a stale row's `ended_at` from its transcript's last
 * write, never from `now`, so the activity feed's 24 h window does not fill with
 * rows that died weeks ago. The agent pass and the repair read an agent's last
 * launch from its state.json, so a relaunched agent with an old row is still
 * inside the spawn grace. Every read uses fs/promises; nothing here touches the
 * database.
 */
import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { getOverdeckHome } from '../paths.js';
import { parseSessionIndex } from '../session-history.js';

/** Session indexes reach 8 MB; the newest entries are at the end. */
const INDEX_TAIL_BYTES = 65_536;
const MAX_TRANSCRIPT_PATHS = 8;

async function readIndexTail(path: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - INDEX_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    if (start === 0) return text;
    const firstNewline = text.indexOf('\n');
    return firstNewline < 0 ? '' : text.slice(firstNewline + 1);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** The transcript the newest entry of a session index names, or null. Reads at most the last 64 KiB of `indexPath`. */
export async function newestIndexedTranscript(indexPath: string): Promise<string | null> {
  const text = await readIndexTail(indexPath);
  return text ? parseSessionIndex(text).findLast((entry) => entry.path)?.path ?? null : null;
}

/** Newest mtime of the transcripts the session index names, or null. Reads at most the last 64 KiB of sessions.json. */
export async function lastTranscriptWriteMs(
  tmuxSession: string,
  deps: { overdeckHome?: string } = {},
): Promise<number | null> {
  const home = deps.overdeckHome ?? getOverdeckHome();
  const text = await readIndexTail(join(home, 'agents', tmuxSession, 'sessions.json'));
  if (!text) return null;
  const paths: string[] = [];
  const entries = parseSessionIndex(text);
  for (let i = entries.length - 1; i >= 0 && paths.length < MAX_TRANSCRIPT_PATHS; i--) {
    const path = entries[i]?.path;
    if (path && !paths.includes(path)) paths.push(path);
  }
  let newest: number | null = null;
  for (const path of paths) {
    try {
      const { mtimeMs } = await stat(path);
      if (newest === null || mtimeMs > newest) newest = mtimeMs;
    } catch {
      // A transcript that moved or was never written proves nothing.
    }
  }
  return newest === null ? null : Math.floor(newest);
}

/** `ended_at` for the boot repair: the last write clamped to [created_at, now]; without one, max(created_at, last_attached_at). Never later than now. */
export function repairEndedAtMs(
  row: { createdAtMs: number; lastAttachedAtMs: number | null },
  lastWriteMs: number | null,
  nowMs: number,
): number {
  const fallback = Math.max(row.createdAtMs, row.lastAttachedAtMs ?? 0);
  const chosen = lastWriteMs === null ? fallback : Math.max(row.createdAtMs, lastWriteMs);
  return Math.min(chosen, nowMs);
}

/** The later of state.json's `startedAt` and `lastResumeAt`, in epoch ms; null on any error or when neither parses. */
export async function agentLaunchMs(
  agentId: string,
  deps: { overdeckHome?: string } = {},
): Promise<number | null> {
  const home = deps.overdeckHome ?? getOverdeckHome();
  try {
    const state = JSON.parse(await readFile(join(home, 'agents', agentId, 'state.json'), 'utf8')) as {
      startedAt?: unknown;
      lastResumeAt?: unknown;
    };
    const times = [state.startedAt, state.lastResumeAt]
      .map((value) => (typeof value === 'string' ? Date.parse(value) : Number.NaN))
      .filter((value) => Number.isFinite(value));
    return times.length > 0 ? Math.max(...times) : null;
  } catch {
    return null;
  }
}
