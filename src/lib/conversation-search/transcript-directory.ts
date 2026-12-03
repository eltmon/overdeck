/**
 * PAN-5930 — maps a transcript path to its project directory, for the
 * conversation-search indexing popover's "Current directory" row. A
 * transcript's encoded folder name is a lossy hash of its launch cwd
 * (`encodeClaudeProjectDir`), so the real directory is recovered by reading
 * the transcript's own `cwd` records and checking the encode round-trips.
 *
 * Leaf module: imports only `node:*`, `encodeClaudeProjectDir` (a storage
 * leaf) and `parentSessionIdFromPath` (zero imports beyond `node:path`), so
 * `lint:circular` stays green.
 */
import { dirname, join } from 'node:path';
import { open } from 'node:fs/promises';

import { encodeClaudeProjectDir } from '../runtimes/storage/claude-code.js';
import { parentSessionIdFromPath } from './transcript-paths.js';

/** Bound on how much of a transcript's head is read looking for its first `cwd`. */
export const CWD_HEAD_MAX_BYTES = 262_144;
/** How long an unresolved target waits before the next read attempt. */
export const UNRESOLVED_RETRY_MS = 60_000;

const CHUNK_BYTES = 16_384;

export interface TranscriptDirectoryResolver {
  /** Synchronous: the known directory, or undefined when the folder has not been read yet. */
  peek(filePath: string): string | undefined;
  /** True when `resolve` would do a read now (Claude layout, not cached or retry time passed, not in flight). */
  needsResolve(filePath: string): boolean;
  /** Reads the head once per folder; never rejects. */
  resolve(filePath: string): Promise<void>;
}

interface Layout {
  /** The encoded folder path, e.g. `<root>/projects/-home-u-app`. */
  folder: string;
  /** The encoded folder name, e.g. `-home-u-app`. */
  enc: string;
  /** The file to read: the parent transcript for a subagent, else `filePath`. */
  target: string;
  /** The subagent's own file, to retry on if a parent-target read fails; null when not a subagent. */
  subagentFallback: string | null;
}

function layoutFor(filePath: string): Layout | null {
  const parts = filePath.split(/[\\/]+/);
  const i = parts.lastIndexOf('projects');
  const enc = i >= 0 ? parts[i + 1] : undefined;
  if (i < 0 || !enc || !enc.startsWith('-') || parts.length <= i + 2) return null;
  const folder = parts.slice(0, i + 2).join('/');
  const parentId = parentSessionIdFromPath(filePath);
  const target = parentId ? join(folder, `${parentId}.jsonl`) : filePath;
  return { folder, enc, target, subagentFallback: parentId ? filePath : null };
}

/** First `cwd` value in `head` that re-encodes to `enc`, or null. */
export function matchingCwdInHead(head: string, enc: string): string | null {
  const pattern = /"cwd":"((?:[^"\\]|\\.)*)"/g;
  for (const match of head.matchAll(pattern)) {
    const capture = match[1]!;
    let value: string;
    try {
      value = JSON.parse(`"${capture}"`);
    } catch {
      continue;
    }
    if (encodeClaudeProjectDir(value) === enc) return value;
  }
  return null;
}

/** Bounded chunked read of a real file's head, looking for a matching `cwd`. */
export async function readMatchingCwd(filePath: string, enc: string, maxBytes: number): Promise<string | null> {
  const handle = await open(filePath, 'r');
  try {
    let buffer = Buffer.alloc(0);
    let bytesRead = 0;
    while (bytesRead < maxBytes) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, maxBytes - bytesRead));
      const { bytesRead: read } = await handle.read(chunk, 0, chunk.length, bytesRead);
      if (read === 0) break;
      buffer = Buffer.concat([buffer, chunk.subarray(0, read)]);
      bytesRead += read;
      const match = matchingCwdInHead(buffer.toString('utf8'), enc);
      if (match !== null) return match;
    }
    return null;
  } finally {
    await handle.close();
  }
}

export function createTranscriptDirectoryResolver(deps?: {
  /** Returns the first cwd in the file head that re-encodes to `enc`, or null; rejects on I/O error. */
  readHead?: (filePath: string, enc: string, maxBytes: number) => Promise<string | null>;
  now?: () => number;
}): TranscriptDirectoryResolver {
  const readHead = deps?.readHead ?? readMatchingCwd;
  const now = deps?.now ?? Date.now;

  const resolved = new Map<string, string>(); // folder -> cwd
  const unresolved = new Map<string, number>(); // target -> retryAt
  const inFlight = new Map<string, Promise<void>>(); // target -> promise

  function peek(filePath: string): string | undefined {
    const layout = layoutFor(filePath);
    if (!layout) return dirname(filePath);
    const cwd = resolved.get(layout.folder);
    if (cwd !== undefined) return cwd;
    if (unresolved.has(layout.target)) return layout.folder;
    return undefined;
  }

  function needsResolve(filePath: string): boolean {
    const layout = layoutFor(filePath);
    if (!layout) return false;
    if (resolved.has(layout.folder)) return false;
    if (inFlight.has(layout.target)) return false;
    const retryAt = unresolved.get(layout.target);
    return retryAt === undefined || now() >= retryAt;
  }

  async function resolve(filePath: string): Promise<void> {
    const layout = layoutFor(filePath);
    if (!layout) return;
    const existing = inFlight.get(layout.target);
    if (existing) return existing;

    const promise = (async () => {
      let match: string | null;
      try {
        match = await readHead(layout.target, layout.enc, CWD_HEAD_MAX_BYTES);
      } catch {
        if (layout.subagentFallback) {
          try {
            match = await readHead(layout.subagentFallback, layout.enc, CWD_HEAD_MAX_BYTES);
          } catch {
            match = null;
          }
        } else {
          match = null;
        }
      }
      if (match !== null) {
        resolved.set(layout.folder, match);
        unresolved.delete(layout.target);
      } else {
        unresolved.set(layout.target, now() + UNRESOLVED_RETRY_MS);
      }
    })().finally(() => {
      inFlight.delete(layout.target);
    });

    inFlight.set(layout.target, promise);
    return promise;
  }

  return { peek, needsResolve, resolve };
}

/** The dashboard's shared resolver. */
export const transcriptDirectoryResolver: TranscriptDirectoryResolver = createTranscriptDirectoryResolver();
