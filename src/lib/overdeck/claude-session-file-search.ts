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

/** How long one listing answers further lookups, so a burst of unknown ids costs one listing. */
const LISTING_REUSE_MS = 2_000;
type SessionFileListing = { startedAt: number; paths: Promise<ReadonlyMap<string, readonly string[]>> };
let listing: SessionFileListing | null = null;

/** Session id → its transcript paths in project dir order, from one read of each project dir. A path can be a dangling link. */
async function readSessionFiles(): Promise<ReadonlyMap<string, readonly string[]>> {
  const root = claudeProjectsRoot();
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

/**
 * PAN-7176: every lookup shares one listing. A sweep per id checked one path in
 * each project dir, and every missing id repeated it when its miss expired. A
 * finished listing also answers for every known miss, so they expire together.
 */
function currentSessionFiles(): Promise<ReadonlyMap<string, readonly string[]>> {
  const now = Date.now();
  if (listing && now - listing.startedAt < LISTING_REUSE_MS) return listing.paths;
  const next: SessionFileListing = {
    startedAt: now,
    paths: readSessionFiles().then(async (paths) => {
      for (const [id, cached] of [...sessionFileByIdCache]) {
        if (cached.path === null) sessionFileByIdCache.set(id, { path: await firstExisting(paths.get(id)), ts: now });
      }
      return paths;
    }),
  };
  listing = next;
  next.paths.catch(() => { if (listing === next) listing = null; });
  return next.paths;
}

/** Find a main-session JSONL `<project-dir>/<session-id>.jsonl` by session id. */
export async function findClaudeSessionFileById(sessionId: string): Promise<string | null> {
  if (!SAFE_SESSION_ID_PATTERN.test(sessionId)) return null;
  const cached = cachedLookup(sessionId);
  if (cached !== undefined) return cached;
  try {
    const found = await firstExisting((await currentSessionFiles()).get(sessionId));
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
