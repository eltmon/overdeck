/**
 * claude-account.ts
 *
 * The launch account stamp (PAN-6352: written when Overdeck launches a Claude
 * Code pane), the "stored_login_refused" record in a transcript, and the one
 * rule that joins them: a session is blocked on the old account only when
 * Claude Code refused its newest turn (PAN-8182). A stamp that names another
 * account proves nothing, because a running session takes a new sign-in at its
 * next request. See .pan/drafts/PAN-8182.md.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOverdeckHome } from './paths.js';
import { readTranscriptTail } from './overdeck/conversation-provider-error.js';
import type { ClaudeSignInIdentity } from './claude-auth.js';

/** The sign-in a launched Claude Code pane started with (PAN-6352 FR-3). */
export interface ClaudeLaunchAccount extends ClaudeSignInIdentity {
  launchedAt: string;
}

/** `~/.overdeck/claude-launch-accounts/<paneName>.json`. */
export function claudeLaunchAccountPath(paneName: string): string {
  return join(getOverdeckHome(), 'claude-launch-accounts', `${paneName}.json`);
}

/**
 * Writes the launch account stamp for `paneName`. A null identity removes
 * the stamp instead, so no stale stamp from an earlier launch survives.
 */
export async function writeClaudeLaunchAccount(
  paneName: string,
  identity: ClaudeSignInIdentity | null,
  now: Date = new Date(),
): Promise<void> {
  const path = claudeLaunchAccountPath(paneName);
  if (identity === null) {
    await rm(path, { force: true });
    return;
  }
  await mkdir(join(getOverdeckHome(), 'claude-launch-accounts'), { recursive: true });
  const stamp: ClaudeLaunchAccount = { ...identity, launchedAt: now.toISOString() };
  await writeFile(path, `${JSON.stringify(stamp)}\n`, { mode: 0o600 });
}

/** Reads the launch account stamp for `paneName`; null when missing or unparseable. */
export async function readClaudeLaunchAccount(paneName: string): Promise<ClaudeLaunchAccount | null> {
  try {
    const raw = await readFile(claudeLaunchAccountPath(paneName), 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const { accountUuid, organizationUuid, launchedAt } = parsed;
    if (typeof accountUuid !== 'string' || accountUuid === '') return null;
    if (typeof launchedAt !== 'string' || launchedAt === '') return null;
    return {
      accountUuid,
      organizationUuid: typeof organizationUuid === 'string' ? organizationUuid : null,
      launchedAt,
    };
  } catch {
    return null;
  }
}

export interface TranscriptAccountEvidence {
  refusedAt: string | null;
}

type JsonRecord = { [key: string]: unknown };

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

/**
 * `refusedAt` is the `timestamp` of the newest non-sidechain `user`/`assistant`
 * record in `tail`, when that record is `type: "assistant"` with
 * `isApiErrorMessage: true` and `apiError: "stored_login_refused"`; otherwise
 * null. Matches these structured fields only, never message text.
 */
export function transcriptAccountEvidence(tail: string, cutFirstLine: boolean): TranscriptAccountEvidence {
  const tailLines = tail.split('\n');
  if (cutFirstLine) tailLines.shift();

  let refusedAt: string | null = null;
  for (const line of tailLines.reverse()) {
    if (!line.trim()) continue;
    let record: JsonRecord | null;
    try {
      record = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!record) continue;
    if (record['isSidechain'] === true) continue;
    const type = record['type'];
    if (type !== 'user' && type !== 'assistant') continue;
    if (type === 'assistant' && record['isApiErrorMessage'] === true && record['apiError'] === 'stored_login_refused') {
      refusedAt = typeof record['timestamp'] === 'string' ? record['timestamp'] : null;
    }
    break;
  }

  return { refusedAt };
}

/** Reads at most 64 KiB from the end of the transcript and parses the refusal evidence; null on any read error. */
export async function readTranscriptAccountEvidence(path: string): Promise<TranscriptAccountEvidence | null> {
  const tail = await readTranscriptTail(path);
  return tail ? transcriptAccountEvidence(tail.text, tail.cutFirstLine) : null;
}

/**
 * The one rule for a session that is blocked on the old account (PAN-8182
 * D-1): its newest turn was refused at or after its launch, or at any time
 * when it has no launch stamp.
 */
export function isRefusedSinceLaunch(evidence: TranscriptAccountEvidence | null, stamp: ClaudeLaunchAccount | null): boolean {
  if (!evidence?.refusedAt) return false;
  return !stamp || evidence.refusedAt >= stamp.launchedAt;
}
