import { existsSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { readdir, mkdir, rm, stat, realpath } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

import { getOverdeckHome } from '../../../lib/paths.js';
import { ALLOWED_ATTACHMENT_EXTENSIONS } from '../../../lib/overdeck/attachment-extensions.js';
import { DRAFT_ATTACHMENT_MAX_AGE_MS, isValidDraftId } from '../../../lib/overdeck/conversation-drafts.js';
import { relativeInside } from '../../../lib/projects/path-containment.js';

const CONVERSATION_ATTACHMENTS_DIR = 'conversation-attachments';

/** Run async tasks in bounded batches to avoid unbounded Promise.all
 *  that can exhaust file descriptors or memory under heavy load. */
export async function runInBatches<T>(items: T[], batchSize: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    await Promise.all(batch.map(fn));
  }
}

/** Max JSONL line length to process. Lines larger than this are skipped to
 *  prevent readline from stalling permanently on oversized input (e.g. a
 *  single-line base64 payload >15 MB). */
const MAX_JSONL_LINE_LENGTH = 15 * 1024 * 1024;

/** Bounded LRU cache for readSessionAttachmentBasenames to avoid full JSONL
 *  rescans when the session file has not changed. Key = sessionFile:mtimeMs. */
const SESSION_ATTACHMENT_CACHE_MAX = 100;
const sessionAttachmentCache = new Map<string, Set<string>>();

function getAttachmentCacheKey(sessionFile: string, mtimeMs: number): string {
  return `${sessionFile}:${mtimeMs}`;
}

function setAttachmentCache(sessionFile: string, mtimeMs: number, basenames: Set<string>): void {
  const key = getAttachmentCacheKey(sessionFile, mtimeMs);
  sessionAttachmentCache.set(key, basenames);
  // Evict oldest entries if over max
  if (sessionAttachmentCache.size > SESSION_ATTACHMENT_CACHE_MAX) {
    const firstKey = sessionAttachmentCache.keys().next().value;
    if (firstKey !== undefined) {
      sessionAttachmentCache.delete(firstKey);
    }
  }
}

function getAttachmentCache(sessionFile: string, mtimeMs: number): Set<string> | undefined {
  const key = getAttachmentCacheKey(sessionFile, mtimeMs);
  return sessionAttachmentCache.get(key);
}

/** Conversation names are sanitized to [a-zA-Z0-9_-]{1,64} on creation.
 *  Re-validate here for defense-in-depth against path traversal. */
function assertSafeName(name: string): void {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
    throw new Error('Invalid conversation name');
  }
}

export function getConversationAttachmentsRoot(): string {
  return join(getOverdeckHome(), CONVERSATION_ATTACHMENTS_DIR);
}

export function getConversationAttachmentDir(name: string): string {
  assertSafeName(name);
  return join(getConversationAttachmentsRoot(), name);
}

export async function ensureConversationAttachmentDir(name: string): Promise<string> {
  const dir = getConversationAttachmentDir(name);
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function cleanupConversationAttachments(name: string): Promise<void> {
  assertSafeName(name);
  await rm(getConversationAttachmentDir(name), { recursive: true, force: true });
}

/** Safety-net cleanup: remove attachment directories for conversations that no
 *  longer exist in the database. Catches orphaned files from abandoned/crashed
 *  sessions that the lifecycle poller missed.
 *
 *  PAN-6034: a draft folder (`draft-<draftId>`, Home's unsent attachments) is
 *  kept until its newest file is older than DRAFT_ATTACHMENT_MAX_AGE_MS. Every
 *  other folder is re-checked against the database right before removal, since
 *  a create can move a draft folder into a new conversation's folder after the
 *  name snapshot was taken. */
export async function cleanupOrphanedConversationAttachments(
  deps: { now: () => number } = { now: Date.now },
): Promise<void> {
  try {
    const { getConversationByName, listConversations } = await import('../../../lib/overdeck/conversations.js');
    const convNames = new Set(listConversations().map((c) => c.name));
    const root = getConversationAttachmentsRoot();
    const dirs = await readdir(root, { withFileTypes: true });
    const candidates = dirs
      .filter((entry) => entry.isDirectory() && !convNames.has(entry.name))
      .map((entry) => entry.name);
    await runInBatches(candidates, 10, async (name) => {
      const path = join(root, name);
      if (isDraftAttachmentDirName(name)) {
        if (await isYoungDraftFolder(path, deps.now())) return;
      } else if (getConversationByName(name)) {
        return;
      }
      await rm(path, { recursive: true, force: true }).catch(() => {});
    });
  } catch {
    // ignore — directory may not exist yet
  }
}

function isDraftAttachmentDirName(name: string): boolean {
  return name.startsWith('draft-') && isValidDraftId(name.slice('draft-'.length));
}

/** The newest file's mtime (the folder's own when empty) is within the draft age limit.
 *  An unreadable folder counts as young: the sweep never removes what it cannot inspect. */
async function isYoungDraftFolder(path: string, now: number): Promise<boolean> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile()).map((entry) => join(path, entry.name));
    const mtimes = files.length > 0
      ? await Promise.all(files.map(async (file) => (await stat(file)).mtimeMs))
      : [(await stat(path)).mtimeMs];
    return now - Math.max(...mtimes) <= DRAFT_ATTACHMENT_MAX_AGE_MS;
  } catch {
    return true;
  }
}

async function listConversationAttachmentPaths(name: string): Promise<string[]> {
  const dir = getConversationAttachmentDir(name);
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

/** Is the path below the pre-resolved attachment directory? It follows no links
 *  (no realpath), so the check is I/O-free — safe because we are only
 *  cataloguing references in the JSONL, not accessing the filesystem. */
function isUnderAttachmentDir(resolvedAttachmentDir: string, attachmentPath: string): boolean {
  return Boolean(relativeInside(resolvedAttachmentDir, attachmentPath));
}

async function readSessionAttachmentBasenames(sessionFile: string, name: string): Promise<Set<string>> {
  try {
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(sessionFile)).mtimeMs;
    } catch {
      return new Set<string>();
    }

    const cached = getAttachmentCache(sessionFile, mtimeMs);
    if (cached) {
      return cached;
    }

    // Pre-resolve the attachment directory once (I/O outside the loop).
    // realpath follows symlinks for accuracy; resolve() is the fallback if
    // the directory has not been created yet.
    let resolvedAttachmentDir: string;
    try {
      resolvedAttachmentDir = await realpath(getConversationAttachmentDir(name));
    } catch {
      resolvedAttachmentDir = resolve(getConversationAttachmentDir(name));
    }

    const referenced = new Set<string>();
    const stream = createReadStream(sessionFile, { encoding: 'utf-8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        // Skip oversized lines that could stall the reader (e.g. huge base64)
        if (line.length > MAX_JSONL_LINE_LENGTH) continue;
        let text: string | undefined;
        let structuredFoundPaths = false;
        try {
          const entry = JSON.parse(line);
          // Extract text from known Claude Code JSONL shapes
          if (typeof entry?.message?.content === 'string') {
            text = entry.message.content;
          } else if (Array.isArray(entry?.message?.content)) {
            text = entry.message.content
              .map((c: unknown) => (typeof c === 'string' ? c : (c as { text?: string })?.text ?? ''))
              .join('');
          } else if (typeof entry?.message?.text === 'string') {
            text = entry.message.text;
          } else if (typeof entry?.text === 'string') {
            text = entry.text;
          }
        } catch {
          // Not valid JSON — fall back to raw line regex
          text = line;
        }
        if (text) {
          for (const attachmentPath of extractConversationAttachmentPaths(text)) {
            if (isUnderAttachmentDir(resolvedAttachmentDir, attachmentPath)) {
              referenced.add(basename(attachmentPath));
              structuredFoundPaths = true;
            }
          }
        }
        // Only run regex fallback on the raw JSON line when structured extraction
        // found nothing. This catches tool-use and other shapes where the path may
        // be in nested fields (e.g. tool_use.input, tool_result.content) that
        // structured extraction above does not reach. We JSON-decode the captured
        // value to handle escaped slashes (\/) that appear in raw JSON strings.
        if (!structuredFoundPaths) {
          for (const match of line.matchAll(/"@([^"]+)"/g)) {
          const rawValue = match[1];
          // Only consider values that look like attachment paths
          if (!rawValue.startsWith('/') && !rawValue.startsWith('\\/')) continue;
          let attachmentPath: string;
          try {
            attachmentPath = JSON.parse(`"${rawValue}"`);
          } catch {
            attachmentPath = rawValue;
          }
          if (typeof attachmentPath === 'string' && attachmentPath.startsWith('/')) {
            if (isUnderAttachmentDir(resolvedAttachmentDir, attachmentPath)) {
              referenced.add(basename(attachmentPath));
            }
          }
        }
      }
      }
    } finally {
      rl.close();
      stream.destroy();
    }
    setAttachmentCache(sessionFile, mtimeMs, referenced);
    return referenced;
  } catch {
    return new Set<string>();
  }
}

export async function cleanupUnreferencedConversationAttachments(conversation: { name: string; sessionFile: string | null }): Promise<void> {
  const attachmentPaths = await listConversationAttachmentPaths(conversation.name);
  if (attachmentPaths.length === 0) {
    return;
  }

  // No session file means nothing can reference attachments — delete them all.
  if (!conversation.sessionFile) {
    await runInBatches(attachmentPaths, 10, async (attachmentPath) => {
      await rm(attachmentPath, { force: true });
    });
    return;
  }

  let sessionMtimeMs: number;
  try {
    sessionMtimeMs = (await stat(conversation.sessionFile)).mtimeMs;
  } catch {
    return;
  }

  const referencedBasenames = await readSessionAttachmentBasenames(conversation.sessionFile, conversation.name);

  // Re-stat the session file to tighten against a /stop race: a JSONL write
  // may have landed while we were reading attachment basenames.
  try {
    const freshStats = await stat(conversation.sessionFile);
    if (freshStats.mtimeMs > sessionMtimeMs) {
      sessionMtimeMs = freshStats.mtimeMs;
    }
  } catch {
    // ignore
  }

  await runInBatches(
    attachmentPaths,
    10,
    async (attachmentPath) => {
      if (referencedBasenames.has(basename(attachmentPath))) {
        return;
      }

      try {
        const attachmentMtimeMs = (await stat(attachmentPath)).mtimeMs;
        // >= preserves attachments uploaded in the same mtime tick as the
        // session JSONL write, preventing a race where a just-uploaded file
        // is deleted on stop/archive.
        if (attachmentMtimeMs >= sessionMtimeMs) {
          return;
        }
      } catch {
        return;
      }

      await rm(attachmentPath, { force: true });
    },
  );
}

export function extractConversationAttachmentPaths(message: string): string[] {
  return Array.from(
    // Use a negative lookbehind (?<!\S) instead of a consuming group so that
    // adjacent @-paths (e.g. "@/a @/b") are matched independently. Strip
    // trailing punctuation that is accidentally captured when a sentence or
    // parenthetical ends immediately after the path.
    message.matchAll(/(?<!\S)@(\/[^\s]+)/g),
    ([, attachmentPath]) => {
      let path = attachmentPath;
      while (path.length > 1 && /[.,;:!?)\]}+"']$/.test(path)) {
        path = path.slice(0, -1);
      }
      return path;
    },
  );
}

/** Resolve a path for containment checking, walking parent directories with
 *  realpath to preserve symlink detection even when the target file is missing. */
async function resolveForContainment(attachmentPath: string): Promise<string> {
  try {
    return await realpath(attachmentPath);
  } catch {
    // File does not exist — walk up the directory tree and realpath the
    // nearest existing parent, then append the remaining segments.
    let dir = dirname(attachmentPath);
    const remaining = [basename(attachmentPath)];
    // The parent of `/`, of `.` and of a Windows drive is itself.
    while (dirname(dir) !== dir) {
      try {
        const realDir = await realpath(dir);
        return join(realDir, ...remaining);
      } catch {
        remaining.unshift(basename(dir));
        dir = dirname(dir);
      }
    }
    // Nothing in the path exists — fall back to resolve (still safe against ..)
    return resolve(attachmentPath);
  }
}

export async function isManagedConversationAttachmentPath(attachmentPath: string): Promise<boolean> {
  try {
    const attachmentsRoot = await realpath(getConversationAttachmentsRoot());
    const candidate = await resolveForContainment(attachmentPath);
    return Boolean(relativeInside(attachmentsRoot, candidate));
  } catch {
    return false;
  }
}

export async function isConversationAttachmentPath(name: string, attachmentPath: string): Promise<boolean> {
  try {
    const attachmentDir = resolve(getConversationAttachmentDir(name));
    const candidate = await resolveForContainment(attachmentPath);
    return Boolean(relativeInside(attachmentDir, candidate));
  } catch {
    return false;
  }
}

export async function hasConversationAttachment(name: string, attachmentPath: string): Promise<boolean> {
  try {
    const attachmentDir = await realpath(getConversationAttachmentDir(name));
    const candidate = await resolveForContainment(attachmentPath);
    if (!relativeInside(attachmentDir, candidate)) {
      return false;
    }
    // Use the resolved path for existence check so dangling symlinks inside
    // the root are handled consistently with the containment check.
    return existsSync(candidate);
  } catch {
    return false;
  }
}

export async function removeConversationAttachment(name: string, attachmentPath: string): Promise<boolean> {
  if (!(await isConversationAttachmentPath(name, attachmentPath))) return false;
  await rm(attachmentPath, { force: true });
  return true;
}

const IMAGE_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** Non-image attachment types are served as downloads (Content-Disposition: attachment). */
const DOWNLOAD_CONTENT_TYPES: Readonly<Record<string, string>> = { '.pdf': 'application/pdf' };
const DOWNLOAD_EXTENSIONS: ReadonlySet<string> = new Set(ALLOWED_ATTACHMENT_EXTENSIONS);

/**
 * PAN-4493, PAN-5852: resolve a GET of one attachment to a servable file, or null (→ 404).
 * Any regular file directly in the conversation's attachment folder with an allowed
 * attachment or image extension is servable; path traversal and symlinks that leave
 * the folder resolve to null. `isImage` tells the route whether to serve it inline.
 */
export async function resolveConversationAttachment(
  name: string,
  file: string,
): Promise<{ path: string; contentType: string; isImage: boolean } | null> {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(file) || file.startsWith('.')) return null;
  const ext = extname(file).toLowerCase();
  const imageType = IMAGE_CONTENT_TYPES[ext];
  if (!imageType && !DOWNLOAD_EXTENSIONS.has(ext)) return null;
  const candidate = join(getConversationAttachmentDir(name), file);
  if (!(await hasConversationAttachment(name, candidate))) return null;
  const resolved = await realpath(candidate).catch(() => null);
  if (!resolved) return null;
  const info = await stat(resolved).catch(() => null);
  if (!info?.isFile()) return null;
  return imageType
    ? { path: resolved, contentType: imageType, isImage: true }
    : { path: resolved, contentType: DOWNLOAD_CONTENT_TYPES[ext] ?? 'application/octet-stream', isImage: false };
}
