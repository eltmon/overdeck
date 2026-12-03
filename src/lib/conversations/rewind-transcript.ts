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
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { getHarnessBehavior, type ChatMessage, type HarnessTranscriptKind, type WorkLogEntry } from '@overdeck/contracts';

import { getAgentDir } from '../agents/agent-state-read.js';
import { postCodexHostOp, type HostOpOutcome } from '../codex/app-server-client.js';
import type { LegacyConversation } from '../overdeck/conversations.js';
import { getOverdeckHome } from '../paths.js';
import { acpTranscriptPath } from '../runtimes/storage/acp.js';
import { piSessionsRoot } from '../runtimes/storage/pi.js';
import { renderKeptHistorySeed } from './kept-history-seed.js';
import { reserveForkSession, sanitizeEntryForPlainFork, type JsonlEntry } from './session-fork.js';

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

// ─── Per-tier rewind (PAN-5852 D-8 to D-11, D-29) ────────────────────────────

/** Which copy helper the transcript-copy tier uses, by transcript kind (a table, not a harness branch). */
const TRANSCRIPT_COPY: Record<HarnessTranscriptKind, 'claude' | 'pi' | null> = {
  'claude-jsonl': 'claude',
  'ohmypi-jsonl': 'pi',
  'codex-rollout-jsonl': null,
  'acp-jsonl': null,
  'kimi-wire-jsonl': null,
  'muse-jsonl': null,
  'prime-agent-jsonl': null,
};

/** Fresh-replay: transcript kinds read from one fixed file name, which is renamed aside before the fresh start. */
const FIXED_TRANSCRIPT_RENAMED_ASIDE: Record<HarnessTranscriptKind, boolean> = {
  'claude-jsonl': false,
  'ohmypi-jsonl': false,
  'codex-rollout-jsonl': false,
  'acp-jsonl': true,
  'kimi-wire-jsonl': false,
  'muse-jsonl': false,
  'prime-agent-jsonl': false,
};

export type RewindTranscriptErrorCode = 'harness-refused' | 'resume-failed' | 'seed-failed' | 'host-unreachable';

/** A tier step failed; the service maps the code to the response. */
export class RewindTranscriptError extends Error {
  constructor(readonly code: RewindTranscriptErrorCode, message: string, readonly status: number) {
    super(message);
    this.name = 'RewindTranscriptError';
  }
}

export interface RewindTranscriptDeps {
  setLocator: (conversationName: string, locator: string) => void;
  stopRuntime: (conv: LegacyConversation) => Promise<void>;
  /** Restart the runtime on the current locator; resolves to the resume route's HTTP status. */
  resume: (conv: LegacyConversation) => Promise<{ status: number; error?: string }>;
  postHostOp: (agentId: string, body: Record<string, unknown>) => Promise<HostOpOutcome>;
  waitReady: (agentId: string, timeoutSeconds: number) => Promise<boolean>;
  deliver: (conv: LegacyConversation, message: string) => Promise<{ ok: boolean; failure?: string }>;
  now: () => number;
}

/** The `error` field of a jsonResponse body (an Effect Text body holding JSON), if any. */
function responseError(body: unknown): { error?: string } {
  const raw = (body as { body?: unknown } | null)?.body;
  const text = raw instanceof Uint8Array ? new TextDecoder().decode(raw) : typeof raw === 'string' ? raw : '';
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    return typeof parsed.error === 'string' ? { error: parsed.error } : {};
  } catch {
    return {};
  }
}

/** Production wiring, loaded lazily so this module does not pull the runtime launch graph into every importer. */
export async function defaultRewindTranscriptDeps(): Promise<RewindTranscriptDeps> {
  const [{ setConversationClaudeSessionId }, runtime, reads, identity, delivery, conversationDelivery] = await Promise.all([
    import('../overdeck/conversations.js'),
    import('../overdeck/conversation-runtime.js'),
    import('../overdeck/conversation-reads.js'),
    import('../agents/identity.js'),
    import('../agents/delivery.js'),
    import('../overdeck/conversation-delivery.js'),
  ]);
  return {
    setLocator: setConversationClaudeSessionId,
    stopRuntime: (conv) => runtime.stopConversationRuntime(conv, conv.name),
    resume: async (conv) => {
      const response = await runtime.handleConversationResume(conv.name, { sendResumeContract: false }, {
        resolveSessionFile: reads.resolveSessionFile,
        resumeCause: 'system',
      });
      return { status: response.status, ...responseError(response.body) };
    },
    postHostOp: (agentId, body) => postCodexHostOp(agentId, body, { overdeckHome: getOverdeckHome() }),
    waitReady: identity.waitForReadySignal,
    deliver: (conv, message) => delivery.deliverAgentMessage(conv.tmuxSession, message, 'rewind', conversationDelivery.resolveConversationDeliveryMethod(conv)),
    now: Date.now,
  };
}

/**
 * D-29: delivers the kept-history seed to a freshly resumed session. Never writes
 * `forkStatus`, so later rewinds and forks of this conversation stay eligible.
 */
export async function deliverRewindSeed(conv: LegacyConversation, seed: string, deps: Pick<RewindTranscriptDeps, 'waitReady' | 'deliver'>): Promise<void> {
  const fail = (reason: string) => new RewindTranscriptError(
    'seed-failed',
    `The conversation was rewound, but its history could not be delivered: ${reason}. Open the Terminal tab to check it.`,
    500,
  );
  if (!(await deps.waitReady(conv.tmuxSession, 60))) throw fail('the agent did not become ready within 60 seconds');
  const result = await deps.deliver(conv, seed);
  if (!result.ok) throw fail(result.failure ?? 'delivery was not confirmed');
}

async function restartOnLocator(conv: LegacyConversation, locator: string, deps: RewindTranscriptDeps): Promise<void> {
  deps.setLocator(conv.name, locator);
  await deps.stopRuntime(conv);
  const resumed = await deps.resume(conv);
  if (resumed.status !== 200) {
    throw new RewindTranscriptError(
      'resume-failed',
      `The conversation now ends before the selected message, but its agent did not restart (HTTP ${resumed.status}${resumed.error ? `: ${resumed.error}` : ''}). Resume the conversation to continue.`,
      500,
    );
  }
}

export interface RewindTranscriptInput {
  /** The transcript the cut was resolved in (`readConversationRows`). */
  sessionFile: string;
  /** The cut row and its 1-based position among the parse's user rows. */
  cut: { rowId: string; userOrdinal: number };
  /** The rows before the cut, for a fresh-replay seed. */
  kept: { messages: readonly ChatMessage[]; workLog: readonly WorkLogEntry[] };
}

/**
 * FR-3: rewinds the conversation's history to just before the cut row through its
 * harness tier. No existing transcript file is modified: transcript-copy writes a new
 * file, native-revert uses the harness's own call, and fresh-replay renames the ACP
 * transcript aside before starting fresh.
 */
export async function rewindConversationTranscript(
  conv: LegacyConversation,
  input: RewindTranscriptInput,
  deps: RewindTranscriptDeps,
): Promise<void> {
  const harness = conv.harness ?? 'claude-code';
  const behavior = getHarnessBehavior(harness);
  const tier = behavior.capabilities.conversationRewind;
  if (tier === 'none') throw new RewindTranscriptError('harness-refused', 'This conversation’s agent cannot rewind its history.', 422);

  const copyKind = TRANSCRIPT_COPY[behavior.transcriptKind];
  if (tier === 'transcript-copy' && copyKind === 'claude') {
    const reserved = await reserveForkSession(conv.cwd);
    const { keptConversational } = await copyClaudeSessionBefore(input.sessionFile, reserved.sessionFile, input.cut.rowId);
    if (keptConversational > 0) return restartOnLocator(conv, reserved.sessionId, deps);
    // The cut is the first message: resume fresh. The stub holds no conversation, so it is not kept.
    await rm(reserved.sessionFile, { force: true });
    return restartOnLocator(conv, randomUUID(), deps);
  }

  if (tier === 'transcript-copy' && copyKind === 'pi') {
    const copied = await copyPiSessionBefore(input.sessionFile, piSessionsRoot(getAgentDir(conv.tmuxSession)), input.cut.rowId);
    return restartOnLocator(conv, copied.sessionId, deps);
  }

  if (tier === 'native-revert') {
    const outcome = await deps.postHostOp(conv.tmuxSession, { op: 'revert', userOrdinal: input.cut.userOrdinal });
    if (!outcome.ok) throw new RewindTranscriptError('host-unreachable', `The Codex host did not answer: ${outcome.message}`, 500);
    const { status, body } = outcome.response;
    if (status === 200) return;
    const message = typeof body['error'] === 'string' ? body['error'] : `Codex refused the rewind (HTTP ${status})`;
    throw new RewindTranscriptError(status === 409 ? 'harness-refused' : 'host-unreachable', message, status === 409 ? 409 : 500);
  }

  if (tier === 'transcript-copy') throw new RewindTranscriptError('harness-refused', 'This conversation’s agent cannot rewind its history.', 422);

  // fresh-replay: the ACP family reads one fixed transcript name, so move it aside (never delete it).
  if (FIXED_TRANSCRIPT_RENAMED_ASIDE[behavior.transcriptKind]) {
    const current = acpTranscriptPath(conv.tmuxSession);
    const aside = current.replace(/acp-session\.jsonl$/, `acp-session.rewound-${deps.now()}.jsonl`);
    await rename(current, aside).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  await restartOnLocator(conv, randomUUID(), deps);
  await deliverRewindSeed(conv, renderKeptHistorySeed(input.kept.messages, undefined, input.kept.workLog), deps);
}
