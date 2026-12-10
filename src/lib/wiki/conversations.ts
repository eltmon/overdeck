import { createReadStream } from 'node:fs';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

import { INJECTED_TEXT_PREFIXES } from '../conversation-search/chunker.js';
import { claudeProjectsRoot } from '../runtimes/storage/claude-code.js';
import { redactInChunks, secretPatternsIn } from './redact.js';
import { isWikiRoot } from './scan.js';

const ASSISTANT_TEXT_CAP = 4_000;

export interface SessionCandidate {
  file: string;
  sessionId: string;
  score: number;
  operatorMessages: number;
  lastTimestamp: string | null;
  cwd: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function textBlocksOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((block): block is { type: string; text: string } => isRecord(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text);
}

function messageText(entry: Record<string, unknown>): string | null {
  const message = entry.message;
  if (!isRecord(message)) return null;
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return textBlocksOf(content).join('\n');
  return null;
}

/**
 * A double-quoted phrase is one term; other text splits on whitespace;
 * lower-cased; empty terms dropped (D7).
 */
export function topicTerms(topic: string): string[] {
  const terms: string[] = [];
  const re = /"([^"]+)"|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(topic)) !== null) {
    const term = (match[1] ?? match[2] ?? '').toLowerCase();
    if (term !== '') terms.push(term);
  }
  return terms;
}

/**
 * The typed text of a transcript entry, or null when it is a tool result,
 * meta line, sidechain, non-human origin, or injected block (facts 12, 13).
 */
export function operatorText(entry: unknown): string | null {
  if (!isRecord(entry)) return null;
  if (entry.type !== 'user') return null;
  if (entry.isSidechain === true) return null;

  if (isRecord(entry.origin)) {
    if (entry.origin.kind !== 'human') return null;
  } else {
    if (entry.isMeta === true) return null;
    if (entry.isCompactSummary === true) return null;
  }

  const text = messageText(entry);
  if (text === null) return null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('<')) return null;
  if (trimmed.startsWith('Base directory for this skill')) return null;
  for (const prefix of INJECTED_TEXT_PREFIXES) {
    if (trimmed.startsWith(prefix)) return null;
  }
  return text;
}

/**
 * The assistant's prose for a transcript entry: text blocks only, never
 * tool_use, tool_result or thinking.
 */
export function assistantText(entry: unknown): string | null {
  if (!isRecord(entry)) return null;
  if (entry.type !== 'assistant') return null;
  if (entry.isSidechain === true) return null;

  const message = entry.message;
  if (!isRecord(message)) return null;
  const texts = textBlocksOf(message.content);
  if (texts.length === 0) return null;
  return texts.join('\n');
}

/**
 * Read a transcript line by line, never whole: transcripts can be hundreds
 * of megabytes. A line that is not valid JSON is skipped. Open read-only.
 */
async function* readJsonLines(file: string): AsyncGenerator<unknown> {
  const stream = createReadStream(file, { encoding: 'utf8', flags: 'r' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (line.trim() === '') continue;
      try {
        yield JSON.parse(line);
      } catch {
        continue;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') return 0;
  let count = 0;
  let index = 0;
  for (;;) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) return count;
    count++;
    index = found + needle.length;
  }
}

async function collectJsonlFiles(projectsRoot: string): Promise<string[]> {
  let projectDirs;
  try {
    projectDirs = await readdir(projectsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of projectDirs) {
    if (!entry.isDirectory()) continue;
    const projectPath = join(projectsRoot, entry.name);
    let sessionEntries;
    try {
      sessionEntries = await readdir(projectPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sessionEntry of sessionEntries) {
      if (sessionEntry.isFile() && sessionEntry.name.endsWith('.jsonl')) {
        files.push(join(projectPath, sessionEntry.name));
      }
    }
  }
  return files;
}

async function rankOneFile(file: string, terms: string[]): Promise<SessionCandidate> {
  const sessionId = basename(file).replace(/\.jsonl$/, '');
  let score = 0;
  let operatorMessages = 0;
  let lastTimestamp: string | null = null;
  let cwd: string | null = null;

  for await (const entry of readJsonLines(file)) {
    if (isRecord(entry)) {
      if (typeof entry.timestamp === 'string' && (lastTimestamp === null || entry.timestamp > lastTimestamp)) {
        lastTimestamp = entry.timestamp;
      }
      if (cwd === null && typeof entry.cwd === 'string') {
        cwd = entry.cwd;
      }
    }

    const text = operatorText(entry);
    if (text !== null) {
      operatorMessages++;
      const lower = text.toLowerCase();
      for (const term of terms) {
        score += countOccurrences(lower, term);
      }
    }
  }

  return { file, sessionId, score, operatorMessages, lastTimestamp, cwd };
}

async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * Rank Claude Code sessions by case-insensitive occurrences of the topic's
 * terms in their operator messages (D7). `since` drops sessions whose last
 * message predates it, and skips reading a file whose mtime already shows
 * it cannot qualify.
 */
export async function rankSessions(opts: { topic: string; projectsRoot?: string; since?: string }): Promise<SessionCandidate[]> {
  const projectsRoot = opts.projectsRoot ?? claudeProjectsRoot();
  const terms = topicTerms(opts.topic);
  const sinceDate = opts.since !== undefined ? new Date(opts.since) : null;

  const files = await collectJsonlFiles(projectsRoot);

  const results = await mapConcurrent(files, 4, async (file): Promise<SessionCandidate | null> => {
    if (sinceDate !== null) {
      const stats = await stat(file).catch(() => null);
      if (stats !== null && stats.mtime < sinceDate) return null;
    }
    return rankOneFile(file, terms);
  });

  let candidates = results.filter((r): r is SessionCandidate => r !== null && r.score > 0);
  if (sinceDate !== null) {
    candidates = candidates.filter((c) => c.lastTimestamp !== null && new Date(c.lastTimestamp) >= sinceDate);
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.lastTimestamp ?? '').localeCompare(a.lastTimestamp ?? '');
  });

  return candidates;
}

/**
 * A Markdown document with a session's operator messages and the assistant's
 * prose, in order, with no tool calls, tool output or thinking, every text
 * redacted in chunks (D8).
 */
export async function condenseSession(file: string): Promise<string> {
  const sessionId = basename(file).replace(/\.jsonl$/, '');
  let firstTimestamp: string | null = null;
  let lastTimestamp: string | null = null;
  let cwd: string | null = null;
  const sections: string[] = [];

  for await (const entry of readJsonLines(file)) {
    const timestamp = isRecord(entry) && typeof entry.timestamp === 'string' ? entry.timestamp : null;
    if (timestamp !== null) {
      if (firstTimestamp === null) firstTimestamp = timestamp;
      if (lastTimestamp === null || timestamp > lastTimestamp) lastTimestamp = timestamp;
    }
    if (cwd === null && isRecord(entry) && typeof entry.cwd === 'string') cwd = entry.cwd;

    const opText = operatorText(entry);
    if (opText !== null) {
      sections.push(`## Operator — ${timestamp ?? ''}\n\n${redactInChunks(opText)}`);
      continue;
    }

    const asstText = assistantText(entry);
    if (asstText !== null) {
      const redacted = redactInChunks(asstText);
      const capped = redacted.length > ASSISTANT_TEXT_CAP ? `${redacted.slice(0, ASSISTANT_TEXT_CAP)} […]` : redacted;
      sections.push(`## Assistant — ${timestamp ?? ''}\n\n${capped}`);
    }
  }

  const header = `# Session ${sessionId}`;
  const sourceLine = `Source: Claude Code session, cwd ${cwd ?? 'unknown'}, ${firstTimestamp ?? 'unknown'} to ${lastTimestamp ?? 'unknown'}`;
  return [header, '', sourceLine, '', ...sections].join('\n\n');
}

export interface IngestOptions {
  topic: string;
  projectsRoot?: string;
  limit?: number;
  since?: string;
  dryRun?: boolean;
}

export interface IngestResult {
  ranked: SessionCandidate[];
  written: string[];
  refused: { file: string; pattern: string }[];
}

/**
 * Rank, condense and redact Claude Code sessions matching a topic, and write
 * the ones that pass a post-redaction secret check under raw/conversations/
 * (D6, D7, D8, FR-5, FR-6).
 */
export async function ingestConversations(rootDir: string, opts: IngestOptions): Promise<IngestResult> {
  if (!(await isWikiRoot(rootDir))) {
    throw new Error(`Not a wiki root: ${rootDir}`);
  }

  const limit = opts.limit ?? 20;
  const ranked = await rankSessions({ topic: opts.topic, projectsRoot: opts.projectsRoot, since: opts.since });
  const selected = ranked.slice(0, limit);

  const written: string[] = [];
  const refused: { file: string; pattern: string }[] = [];

  for (const candidate of selected) {
    const condensed = await condenseSession(candidate.file);
    const patterns = secretPatternsIn(condensed);
    if (patterns.length > 0) {
      refused.push({ file: candidate.file, pattern: patterns[0] });
      continue;
    }
    if (opts.dryRun) continue;

    const datePrefix = candidate.lastTimestamp?.slice(0, 10) ?? '';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(datePrefix) ? datePrefix : 'undated';
    const relPath = `raw/conversations/${date}-${candidate.sessionId.slice(0, 8)}.md`;
    const outPath = join(rootDir, relPath);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, condensed, 'utf8');
    written.push(relPath);
  }

  return { ranked, written, refused };
}
