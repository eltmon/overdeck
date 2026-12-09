/**
 * claude-account.ts
 *
 * PAN-6352 WI-2: the same-account rule, the launch account stamp (written
 * when Overdeck launches a Claude Code pane), and transcript account
 * evidence — the session-owner record and the "stored_login_refused"
 * refusal record. See .pan/drafts/PAN-6352.md glossary for "Same account",
 * "Session owner record", "Refusal record" and "Launch account stamp".
 */
import { constants } from 'node:fs';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOverdeckHome } from './paths.js';
import { readTranscriptTail } from './overdeck/conversation-provider-error.js';
import type { ClaudeSignInIdentity } from './claude-auth.js';

const HEAD_BYTES = 64 * 1024;

/** Glossary "Same account": accountUuid equal, and when both carry organizationUuid, those equal (lowercase). */
export function isSameClaudeAccount(a: ClaudeSignInIdentity, b: ClaudeSignInIdentity): boolean {
  if (a.accountUuid !== b.accountUuid) return false;
  if (a.organizationUuid !== null && b.organizationUuid !== null) {
    return a.organizationUuid.toLowerCase() === b.organizationUuid.toLowerCase();
  }
  return true;
}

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
  owner: ClaudeSignInIdentity | null;
  refusedAt: string | null;
}

type JsonRecord = { [key: string]: unknown };

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

/** The first `session-owner` record found walking `lines` in the given order, else null. */
function ownerFromLines(lines: readonly string[]): ClaudeSignInIdentity | null {
  for (const line of lines) {
    if (!line.trim()) continue;
    let record: JsonRecord | null;
    try {
      record = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!record || record['type'] !== 'session-owner') continue;
    const accountUuid = record['accountUuid'];
    if (typeof accountUuid !== 'string' || accountUuid === '') continue;
    const organizationUuid = record['organizationUuid'];
    return { accountUuid, organizationUuid: typeof organizationUuid === 'string' ? organizationUuid : null };
  }
  return null;
}

/**
 * `owner` is the newest `session-owner` record in `tail`, else the first one
 * in `head`. `refusedAt` is the `timestamp` of the newest non-sidechain
 * `user`/`assistant` record in `tail`, when that record is `type: "assistant"`
 * with `isApiErrorMessage: true` and `apiError: "stored_login_refused"`;
 * otherwise null. Matches these structured fields only, never message text.
 */
export function transcriptAccountEvidence(
  tail: string,
  cutFirstLine: boolean,
  head: string | null,
): TranscriptAccountEvidence {
  const tailLines = tail.split('\n');
  if (cutFirstLine) tailLines.shift();

  const reversedTailLines = [...tailLines].reverse();
  const owner = ownerFromLines(reversedTailLines) ?? (head !== null ? ownerFromLines(head.split('\n')) : null);

  let refusedAt: string | null = null;
  for (const line of reversedTailLines) {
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

  return { owner, refusedAt };
}

/** The transcript's first 64 KiB; null on any error (missing file, non-file, read failure). */
async function readTranscriptHead(path: string): Promise<string | null> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) return null;
      const length = Math.min(HEAD_BYTES, info.size);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, 0);
      return buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Reads at most 64 KiB from each end of the transcript and parses the account evidence; null on any read error. */
export async function readTranscriptAccountEvidence(path: string): Promise<TranscriptAccountEvidence | null> {
  const tail = await readTranscriptTail(path);
  if (!tail) return null;
  const head = await readTranscriptHead(path);
  return transcriptAccountEvidence(tail.text, tail.cutFirstLine, head);
}
