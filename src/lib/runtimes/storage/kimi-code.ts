/**
 * Kimi Code transcript storage (PAN-3958 CH-7, D11): the only place that knows
 * where the native Kimi CLI keeps its sessions —
 * `~/.kimi-code/sessions/<work-dir key>/<session-id>/agents/main/wire.jsonl`.
 *
 * Leaf module: imports only `node:*` and `access-denied.ts`, so any layer can import it without
 * creating a cycle. `npm run lint:harness-storage` keeps these paths from being
 * rebuilt anywhere else.
 *
 * Sync twins (PAN-3958): `findKimiWirePath` and `findLatestKimiSession` (async: `…Async`) exist because
 * these callers run in synchronous contexts and cannot await:
 * - `findKimiWirePath`: src/lib/runtimes/kimi-code.ts:451 (`getSessionPath`) and :625 (`listSessions`),
 *   both sync by the runtime interface.
 * - `findLatestKimiSession`: src/lib/runtimes/storage/kimi-code.ts:48 (`findKimiWirePath`'s fallback).
 * Do not add new synchronous callers; server-reachable code uses the async variants.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { reportDenied } from './access-denied.js';

/** Kimi Code's home directory: `~/.kimi-code`. */
export function kimiHomeDefault(): string {
  return join(homedir(), '.kimi-code');
}

/** One Kimi session's transcript: `<kimiHome>/sessions/<work-dir key>/<session-id>/agents/main/wire.jsonl`. */
export function kimiWirePath(kimiHome: string, workDir: string, sessionId: string): string {
  return join(kimiSessionsRoot(kimiHome, workDir), sessionId, 'agents', 'main', 'wire.jsonl');
}

/** True for a native Kimi CLI transcript path (`.../agents/main/wire.jsonl`). */
export function isKimiWirePath(path: string): boolean {
  return path.endsWith('/agents/main/wire.jsonl');
}

/**
 * The main transcript of every session below `sessionsRoot` (`<kimiHome>/sessions`), without
 * those of subagents. Throws when `sessionsRoot` cannot be listed; a folder below it that may not
 * be read goes to `onDenied`.
 */
export async function listKimiWirePaths(sessionsRoot: string, onDenied?: (folder: string) => void): Promise<string[]> {
  const paths: string[] = [];
  for (const bucket of await readdir(sessionsRoot)) {
    const bucketDir = join(sessionsRoot, bucket);
    for (const session of await readdir(bucketDir).catch(reportDenied<string[]>(bucketDir, [], onDenied))) {
      const path = join(bucketDir, session, 'agents', 'main', 'wire.jsonl');
      const info = await stat(path).catch(reportDenied(join(bucketDir, session), null, onDenied));
      if (info?.isFile()) paths.push(path);
    }
  }
  return paths;
}

/**
 * Locate wire.jsonl for a specific captured session id under the workspace's
 * bucket. Falls back to the newest session directory when the captured id's
 * wire.jsonl is missing (e.g. never captured, or the id file is stale).
 */
export function findKimiWirePath(kimiHome: string, workspace: string, sessionId: string | null): string | null {
  if (sessionId) {
    const candidate = join(kimiSessionsRoot(kimiHome, workspace), sessionId, 'agents', 'main', 'wire.jsonl');
    if (existsSync(candidate)) return candidate;
  }
  return findLatestKimiSession(kimiHome, workspace);
}

/** Fallback: the newest session directory by wire.jsonl mtime under the workspace's bucket. */
export function findLatestKimiSession(kimiHome: string, workspace: string): string | null {
  const bucketDir = kimiSessionsRoot(kimiHome, workspace);
  let entries: string[];
  try {
    entries = readdirSync(bucketDir);
  } catch {
    return null;
  }
  let newest: { path: string; mtimeMs: number } | null = null;
  for (const entry of entries) {
    const wirePath = join(bucketDir, entry, 'agents', 'main', 'wire.jsonl');
    let mtimeMs: number;
    try {
      mtimeMs = statSync(wirePath).mtimeMs;
    } catch {
      continue;
    }
    if (!newest || mtimeMs > newest.mtimeMs) newest = { path: wirePath, mtimeMs };
  }
  return newest?.path ?? null;
}

/** The per-work-dir session bucket name Kimi derives from the absolute work dir. */
export function kimiWorkDirKey(workDir: string): string {
  const hash = createHash('sha256').update(workDir).digest('hex').slice(0, 12);
  return `wd_${basename(workDir)}_${hash}`;
}

/** A work dir's session bucket: `<kimiHome>/sessions/<work-dir key>`. */
export function kimiSessionsRoot(kimiHome: string, workDir: string): string {
  return join(kimiHome, 'sessions', kimiWorkDirKey(workDir));
}

/**
 * Async twin of {@link findKimiWirePath} (PAN-1837 review fix, P2). The
 * dashboard's transcript resolver runs on the event loop and Command Deck
 * polling re-resolves the same session repeatedly, so the sync
 * readdirSync/statSync walk would block the loop on every poll as a
 * session's history grows. The runtime's sync interface methods keep the
 * sync versions above (see the module header).
 */
export async function findKimiWirePathAsync(
  kimiHome: string,
  workspace: string,
  sessionId: string | null,
): Promise<string | null> {
  if (sessionId) {
    const candidate = join(kimiSessionsRoot(kimiHome, workspace), sessionId, 'agents', 'main', 'wire.jsonl');
    try {
      await stat(candidate);
      return candidate;
    } catch { /* fall through to newest-session fallback */ }
  }
  return findLatestKimiSessionAsync(kimiHome, workspace);
}

export async function findLatestKimiSessionAsync(
  kimiHome: string,
  workspace: string,
): Promise<string | null> {
  const bucketDir = kimiSessionsRoot(kimiHome, workspace);
  const entries = await readdir(bucketDir).catch(() => []);
  let newest: { path: string; mtimeMs: number } | null = null;
  for (const entry of entries.sort()) {
    const path = join(bucketDir, entry, 'agents', 'main', 'wire.jsonl');
    const mtimeMs = await stat(path).then(info => info.mtimeMs, () => -1);
    if (mtimeMs >= 0 && (!newest || mtimeMs > newest.mtimeMs || (mtimeMs === newest.mtimeMs && path < newest.path))) {
      newest = { path, mtimeMs };
    }
  }
  return newest?.path ?? null;
}
