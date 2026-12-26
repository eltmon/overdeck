import { randomUUID } from 'crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { getOverdeckHome } from './paths.js';

export const BRIEFING_UPDATE_TAG = 'overdeck-briefing-update';

/** The live briefing's section and heading (`briefing-assembler.ts`) whose lines are news. */
const WORKSPACE_SECTION = '## Current Workspace';
const STATUSES_HEADING = 'Recent workspace statuses:';
const MAX_REMEMBERED_LINES = 200;

/** What one session has already received (PAN-7461). */
interface BriefingSessionMarker {
  sessionId: string;
  sessionStartedAtMs: number;
  /** The knowledge index was sent, or there was none to send. */
  knowledgeSent: boolean;
  /** Briefing lines the session has, from its launch prompt or from a later message. */
  briefingLines: string[];
  updatedAt: string;
}

export interface RecordBriefingSessionStartInput {
  sessionId: string;
  now?: Date;
}

export interface AppendFreshBriefingUpdateInput {
  sessionId: string;
  context: string;
  /** The returned context is at most this long, as far as this function adds to it. */
  maxChars: number;
}

export interface AppendFreshBriefingUpdateResult {
  context: string;
  injected: boolean;
  /** Lines to pass to `recordSessionDelivery` once the answer has left. */
  briefingLines: string[];
}

export interface SessionDelivery {
  knowledge?: boolean;
  briefingLines?: string[];
}

export function resolveSessionContextBriefingPath(): string {
  return briefingFilePath();
}

export async function ensureSessionContextBriefingFile(): Promise<string> {
  const path = resolveSessionContextBriefingPath();
  try {
    await stat(path);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '# Overdeck Session Context\n\nNo live briefing has been generated yet.\n', 'utf8');
  }
  return path;
}

/** The launch prompt carried the briefing as it is now, so its lines count as sent. */
export async function recordBriefingSessionStart(input: RecordBriefingSessionStartInput): Promise<void> {
  const now = input.now ?? new Date();
  const [marker, briefing] = await Promise.all([readMarker(input.sessionId), readBriefing()]);
  await writeMarker({
    sessionId: input.sessionId,
    sessionStartedAtMs: now.getTime(),
    knowledgeSent: marker?.knowledgeSent ?? false,
    briefingLines: briefing ? briefingNewsLines(briefing.content) : [],
    updatedAt: now.toISOString(),
  });
}

export async function readSessionDelivery(sessionId: string): Promise<{ knowledgeSent: boolean }> {
  return { knowledgeSent: (await readMarker(sessionId))?.knowledgeSent ?? false };
}

/** Record what an answer carried. Call it only when the answer left in time. */
export async function recordSessionDelivery(sessionId: string, delivery: SessionDelivery): Promise<void> {
  const now = new Date();
  const marker = await readMarker(sessionId);
  await writeMarker({
    sessionId,
    sessionStartedAtMs: marker?.sessionStartedAtMs ?? now.getTime(),
    knowledgeSent: delivery.knowledge || (marker?.knowledgeSent ?? false),
    briefingLines: [...new Set([...marker?.briefingLines ?? [], ...delivery.briefingLines ?? []])].slice(-MAX_REMEMBERED_LINES),
    updatedAt: now.toISOString(),
  });
}

/**
 * Add the briefing lines this session does not have yet, as many as fit. Records nothing: the caller
 * passes `briefingLines` to `recordSessionDelivery`, and a line that did not fit comes later.
 */
export async function appendFreshBriefingUpdate(
  input: AppendFreshBriefingUpdateInput,
): Promise<AppendFreshBriefingUpdateResult> {
  const unchanged = { context: input.context, injected: false, briefingLines: [] };
  const briefing = await readBriefing();
  if (!briefing) return unchanged;
  const current = briefingNewsLines(briefing.content);
  const marker = await readMarker(input.sessionId);
  // No SessionStart came (Codex, Pi): the launch prompt carried these lines.
  if (!marker) return { ...unchanged, briefingLines: current };

  const known = new Set(marker.briefingLines);
  const sent: string[] = [];
  let context = input.context;
  for (const line of current) {
    if (known.has(line)) continue;
    const next = [input.context, buildBriefingUpdateBlock([...sent, line].join('\n'), briefing.mtimeMs)].filter(Boolean).join('\n');
    if (next.length > input.maxChars) continue;
    sent.push(line);
    context = next;
  }
  return { context, injected: sent.length > 0, briefingLines: sent };
}

/**
 * The workspace status lines. The counts above them change all the time and say nothing. A briefing
 * without the section has no lines to tell apart, so all of them count.
 */
function briefingNewsLines(content: string): string[] {
  const lines = content.split('\n').map((line) => line.trim()).filter(Boolean);
  const section = lines.indexOf(WORKSPACE_SECTION);
  if (section < 0) return [...new Set(lines)];
  const end = lines.findIndex((line, index) => index > section && line.startsWith('## '));
  const body = lines.slice(section + 1, end < 0 ? undefined : end);
  const heading = body.indexOf(STATUSES_HEADING);
  return heading < 0 ? [] : [...new Set(body.slice(heading + 1))];
}

function buildBriefingUpdateBlock(content: string, mtimeMs: number): string {
  return [
    `<${BRIEFING_UPDATE_TAG} mtime="${new Date(mtimeMs).toISOString()}">`,
    escapeBriefingContent(content),
    `</${BRIEFING_UPDATE_TAG}>`,
  ].join('\n');
}

function escapeBriefingContent(content: string): string {
  return content.replaceAll(`<${BRIEFING_UPDATE_TAG}`, `\\u003c${BRIEFING_UPDATE_TAG}`)
    .replaceAll(`</${BRIEFING_UPDATE_TAG}>`, `\\u003c/${BRIEFING_UPDATE_TAG}\\u003e`);
}

async function readBriefing(): Promise<{ content: string; mtimeMs: number } | null> {
  try {
    const path = briefingFilePath();
    const [fileStat, content] = await Promise.all([stat(path), readFile(path, 'utf8')]);
    return { content, mtimeMs: fileStat.mtimeMs };
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

async function readMarker(sessionId: string): Promise<BriefingSessionMarker | null> {
  try {
    const raw = await readFile(markerFilePath(sessionId), 'utf8');
    const parsed = JSON.parse(raw) as Partial<BriefingSessionMarker>;
    if (parsed.sessionId !== sessionId || typeof parsed.sessionStartedAtMs !== 'number') return null;
    return {
      sessionId,
      sessionStartedAtMs: parsed.sessionStartedAtMs,
      knowledgeSent: parsed.knowledgeSent === true,
      briefingLines: Array.isArray(parsed.briefingLines) ? parsed.briefingLines : [],
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(parsed.sessionStartedAtMs).toISOString(),
    };
  } catch (error) {
    // A crash can leave an empty file; a session must not lose its memory over that.
    if (isNotFound(error) || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function writeMarker(marker: BriefingSessionMarker): Promise<void> {
  const path = markerFilePath(marker.sessionId);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  await rename(tmp, path);
}

function briefingFilePath(): string {
  return join(getOverdeckHome(), 'session-context.md');
}

function markerFilePath(sessionId: string): string {
  return join(getOverdeckHome(), 'briefing', 'sessions', `${Buffer.from(sessionId).toString('base64url')}.json`);
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
