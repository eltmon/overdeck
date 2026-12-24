/**
 * By-id search for Claude Code transcripts under ~/.claude/projects/.
 *
 * Claude keys session files by the cwd AT RUNTIME, so when a repo directory is
 * renamed (e.g. a checkout folder renamed after the product rename) a conversation's
 * recorded cwd goes stale and the deterministic sessionFilePath(cwd, id)
 * points at a dir that no longer exists, while the JSONL itself lives under
 * the new encoded dir. A by-id search recovers it. It also resolves palette
 * hits on indexed Claude sessions that have no conversation row (PAN-3982).
 */
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeProjectsRoot } from '../runtimes/storage/claude-code.js';

const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_DIR_PATTERN = /^[a-zA-Z0-9_.-]+$/;
const READDIR_BATCH_SIZE = 50;

// PAN-2220: memoize by-id lookups. A lookup reads
// EVERY project dir (~2,200 on this machine), and the conversation-list
// enrichment resolves session files per row per request — for each stale-cwd
// conversation that meant a full sweep on every list build (~1.7s of
// event-loop-adjacent syscall storm). A found path is stable (re-verified
// with one existsSync); a miss is re-swept after a short TTL so a transcript
// that appears later is still discovered.
const sessionFileByIdCache = new Map<string, { path: string | null; ts: number }>();
const SESSION_FILE_MISS_TTL_MS = 60_000;

function cachedLookup(id: string): string | null | undefined {
  const cached = sessionFileByIdCache.get(id);
  if (!cached) return undefined;
  if (cached.path) {
    if (existsSync(cached.path)) return cached.path;
    sessionFileByIdCache.delete(id);
    return undefined;
  }
  if (Date.now() - cached.ts < SESSION_FILE_MISS_TTL_MS) return null;
  return undefined;
}

/** Session id → its transcript paths, in project dir order. A path can be a dangling link. */
type SessionFiles = ReadonlyMap<string, readonly string[]>;

/** One read of each project dir. */
async function readSessionFiles(root: string): Promise<SessionFiles> {
  const dirs = (await readdir(root)).filter((dir) => SAFE_DIR_PATTERN.test(dir));
  const paths = new Map<string, string[]>();
  for (let i = 0; i < dirs.length; i += READDIR_BATCH_SIZE) {
    const batch = dirs.slice(i, i + READDIR_BATCH_SIZE);
    const listed = await Promise.all(batch.map((dir) => readdir(join(root, dir)).catch(() => [] as string[])));
    listed.forEach((names, index) => {
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue;
        const id = name.slice(0, -'.jsonl'.length);
        const path = join(root, batch[index]!, name);
        const known = paths.get(id);
        if (known) known.push(path); else paths.set(id, [path]);
      }
    });
  }
  return paths;
}

async function firstExisting(candidates: readonly string[] | undefined): Promise<string | null> {
  for (const candidate of candidates ?? []) {
    if (await stat(candidate).then(() => true, () => false)) return candidate;
  }
  return null;
}

/** Reads the project dirs. The listing also answers for every known miss, so they expire together. */
async function listAndRenewMisses(root: string): Promise<SessionFiles> {
  const startedAt = Date.now();
  const files = await readSessionFiles(root);
  for (const [id, cached] of [...sessionFileByIdCache]) {
    if (cached.path !== null) continue;
    const path = await firstExisting(files.get(id));
    // A lookup may have found it meanwhile; its answer is newer.
    if (sessionFileByIdCache.get(id) === cached) sessionFileByIdCache.set(id, { path, ts: startedAt });
  }
  return files;
}

interface ListingSlot {
  root: string;
  started: boolean;
  running: Promise<SessionFiles>;
  /** The listing for the lookups that came after this one started. */
  next: Promise<SessionFiles> | null;
}
let slot: ListingSlot | null = null;

function startListing(root: string): Promise<SessionFiles> {
  const own: ListingSlot = { root, started: false, next: null, running: Promise.resolve().then(() => {
    own.started = true;
    return listAndRenewMisses(root);
  }) };
  slot = own;
  const release = (): void => { if (slot === own && !own.next) slot = null; };
  own.running.then(release, release);
  return own.running;
}

/**
 * PAN-7176: lookups share a listing, but only one that starts after they asked:
 * an older one may have missed a transcript that exists by now, and a wrong miss
 * is kept for a minute. Lookups that come while a listing runs share the next.
 */
function sessionFilesFromNow(root: string): Promise<SessionFiles> {
  if (!slot || slot.root !== root) return startListing(root);
  if (!slot.started) return slot.running;
  const again = (): Promise<SessionFiles> => startListing(root);
  slot.next ??= slot.running.then(again, again);
  return slot.next;
}

/** Find a main-session JSONL `<project-dir>/<session-id>.jsonl` by session id. */
export async function findClaudeSessionFileById(sessionId: string): Promise<string | null> {
  if (!SAFE_SESSION_ID_PATTERN.test(sessionId)) return null;
  const cached = cachedLookup(sessionId);
  if (cached !== undefined) return cached;
  try {
    const found = await firstExisting((await sessionFilesFromNow(claudeProjectsRoot())).get(sessionId));
    if (found) {
      sessionFileByIdCache.set(sessionId, { path: found, ts: Date.now() });
      return found;
    }
  } catch {
    /* ~/.claude/projects unreadable */
  }
  sessionFileByIdCache.set(sessionId, { path: null, ts: Date.now() });
  return null;
}
