/**
 * PAN-1862 (NFR-3): the reusable session-fork primitive.
 *
 * Forking a Claude Code session = copy its JSONL transcript to a freshly
 * reserved session id and relaunch with `claude --resume <newId>`. Because
 * Anthropic's prompt cache is content-addressed (a hash of the prefix for a
 * given model, NOT the session id), a byte-identical copied history resumed
 * under a new id hits the same cache entries the source session wrote.
 *
 * Extracted from the conversation-panel fork machinery (summary-fork.ts) so
 * summary forks share one copy/reserve code path instead of duplicating it.
 * Conversation forks copy from the last compact boundary, where the summarized
 * tail is the context the fork continues from.
 *
 * The source JSONL is sacred and strictly read-only here (CLAUDE.md).
 */

import { randomUUID } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { streamAllLines } from '../costs/transcript-line-stream.js';
import { claudeProjectsRoot, encodeClaudeProjectDir } from '../runtimes/storage/claude-code.js';
import { COMPACT_BOUNDARY_MARKER, findLastRecord, isCompactBoundary } from '../transcript-last-record.js';

/** Text collected before it is written to the fork. */
const WRITE_CHARS = 1024 * 1024;

export interface ReservedForkSession {
  sessionId: string;
  sessionFile: string;
}

/** Reserve a fresh session id + JSONL path under the cwd's Claude project dir. */
export async function reserveForkSession(cwd: string): Promise<ReservedForkSession> {
  const sessionId = randomUUID();
  const encodedDir = encodeClaudeProjectDir(cwd);
  const sessionsDir = join(claudeProjectsRoot(process.env.HOME ?? ''), encodedDir);
  await mkdir(sessionsDir, { recursive: true });
  return { sessionId, sessionFile: join(sessionsDir, `${sessionId}.jsonl`) };
}

/**
 * Sanitize assistant entries by converting thinking blocks to plain text.
 * This prevents API errors when resuming a session cross-model/provider,
 * since thinking block signatures are bound to the original API request.
 */
export type JsonlEntry = {
  type?: string;
  message?: { content?: Array<Record<string, unknown>> };
  [key: string]: unknown;
};

export function sanitizeEntryForPlainFork(entry: JsonlEntry): JsonlEntry {
  if (entry.type !== 'assistant' || !entry.message || !Array.isArray(entry.message.content)) {
    return entry;
  }

  const sanitizedContent = entry.message.content.map((block: Record<string, unknown>) => {
    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      // Convert thinking block to text block so the new model doesn't
      // attempt to validate a signature bound to a different API request.
      return {
        type: 'text',
        text: `[Thinking]\n${block.thinking}`,
      };
    }
    return block;
  });

  return {
    ...entry,
    message: {
      ...entry.message,
      content: sanitizedContent,
    },
  };
}

/**
 * Copy a session JSONL to `destPath` for a fork.
 *
 * `fullHistory: false` (conversation-fork behavior) slices from the last
 * compact boundary; `true` (review-convoy behavior) copies everything —
 * the discovery context is the payload. Thinking blocks are sanitized in
 * both modes. The source file is never modified.
 */
export async function copySessionForFork(
  sourcePath: string,
  destPath: string,
  opts: { fullHistory?: boolean } = {},
): Promise<void> {
  // PAN-7161: only the copied part is read, line by line. A transcript can be longer than a string can be.
  const boundary = opts.fullHistory ? null : await findLastRecord(sourcePath, COMPACT_BOUNDARY_MARKER, isCompactBoundary);
  const dest = await open(destPath, 'w');
  try {
    let pending = '';
    await streamAllLines(sourcePath, async (line) => {
      pending += `${sanitizeLine(line)}\n`;
      if (pending.length < WRITE_CHARS) return;
      await dest.appendFile(pending);
      pending = '';
    }, boundary?.offset ?? 0);
    if (pending) await dest.appendFile(pending);
    await dest.close();
  } catch (error) {
    await dest.close().catch(() => undefined);
    await rm(destPath, { force: true });
    throw error;
  }
}

/** Strips thinking signatures; a malformed line stays as it is. */
function sanitizeLine(line: string): string {
  try {
    return JSON.stringify(sanitizeEntryForPlainFork(JSON.parse(line)));
  } catch {
    return line;
  }
}
