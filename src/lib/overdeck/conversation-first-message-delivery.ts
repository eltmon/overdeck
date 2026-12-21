/**
 * PAN-7006: a new conversation's first message can be pasted into Claude
 * Code's composer and never submitted. The dashboard then showed the row
 * active and idle for hours, and the `start_conversation` caller had already
 * been told it started.
 *
 * The launch path records one fact here at the moment it delivers the first
 * message: when it did, to which Claude session, and what the delivery
 * reported (`<agents>/<conv-session>/first-message.json`). A `/clear` successor
 * shares the terminal session but not the Claude session id, so its record
 * never matches it. Whether the message started
 * a turn is never stored. It is derived on every read: a live Claude Code
 * conversation whose first message was delivered, but which still has no
 * transcript, did not submit it (Claude Code writes the transcript when a turn
 * starts). The flag clears itself the moment the transcript appears, including
 * after the operator presses Enter by hand.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getAgentDir } from '../agents/agent-state-read.js';

/** How long a delivered first message may take to start a turn before the row says it did not. */
export const FIRST_MESSAGE_START_GRACE_MS = 30_000;

const RECORD_FILE = 'first-message.json';

export interface FirstMessageDeliveryRecord {
  /** ISO time the delivery returned. */
  readonly at: string;
  /** The conversation's Claude session id when the message was delivered. */
  readonly sessionId: string;
  readonly ok: boolean;
  /** The delivery tier that answered (`herdr`, `supervisor`, `tmux`, …). */
  readonly path: string;
  readonly failure?: string;
}

function recordPath(tmuxSession: string): string {
  return join(getAgentDir(tmuxSession), RECORD_FILE);
}

export async function recordFirstMessageDelivery(
  tmuxSession: string,
  sessionId: string,
  delivery: { ok: boolean; path: string; failure?: string },
  now: () => Date = () => new Date(),
): Promise<void> {
  const record: FirstMessageDeliveryRecord = {
    at: now().toISOString(),
    sessionId,
    ok: delivery.ok,
    path: delivery.path,
    ...(delivery.failure ? { failure: delivery.failure } : {}),
  };
  await mkdir(getAgentDir(tmuxSession), { recursive: true });
  await writeFile(recordPath(tmuxSession), `${JSON.stringify(record)}\n`, 'utf-8');
}

/**
 * Logs the first message's delivery and records it. A failed delivery is not
 * thrown: the session is alive and the text may sit in its composer, where one
 * Enter from the operator sends it. A failed write only logs.
 */
export async function noteFirstMessageDelivery(
  tmuxSession: string,
  sessionId: string,
  delivery: { ok: boolean; path: string; failure?: string },
  record: typeof recordFirstMessageDelivery = recordFirstMessageDelivery,
): Promise<void> {
  if (delivery.ok) console.log(`[conversations] first message delivered to ${tmuxSession} via ${delivery.path}`);
  else console.error(`[conversations] first message to ${tmuxSession} was not submitted (${delivery.path}): ${delivery.failure ?? 'unknown failure'}`);
  await record(tmuxSession, sessionId, delivery).catch((error: unknown) => {
    console.warn(`[conversations] could not record the first-message delivery for ${tmuxSession}: ${error instanceof Error ? error.message : String(error)}`);
  });
}

export async function readFirstMessageDelivery(tmuxSession: string): Promise<FirstMessageDeliveryRecord | null> {
  try {
    const parsed = JSON.parse(await readFile(recordPath(tmuxSession), 'utf-8')) as Partial<FirstMessageDeliveryRecord>;
    if (typeof parsed.at !== 'string' || typeof parsed.ok !== 'boolean' || typeof parsed.sessionId !== 'string') return null;
    return parsed as FirstMessageDeliveryRecord;
  } catch {
    return null;
  }
}

/**
 * True when a live Claude Code conversation's first message was delivered (or
 * failed to deliver) to its current Claude session and no turn has started: no
 * transcript after the grace period, or a delivery that reported failure.
 */
export async function conversationFirstMessageUnsent(
  conv: { tmuxSession: string; claudeSessionId?: string | null; harness?: string | null },
  sessionAlive: boolean,
  sessionFile: string | null,
  deps: { read?: typeof readFirstMessageDelivery; nowMs?: () => number } = {},
): Promise<boolean> {
  if (!sessionAlive) return false;
  if ((conv.harness ?? 'claude-code') !== 'claude-code') return false;
  if (sessionFile && existsSync(sessionFile)) return false;
  const record = await (deps.read ?? readFirstMessageDelivery)(conv.tmuxSession);
  if (!record || record.sessionId !== conv.claudeSessionId) return false;
  if (!record.ok) return true;
  const deliveredMs = Date.parse(record.at);
  return Number.isFinite(deliveredMs) && (deps.nowMs ?? Date.now)() - deliveredMs >= FIRST_MESSAGE_START_GRACE_MS;
}
