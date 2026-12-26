/**
 * Compact-and-send for an idle Claude Code conversation (PAN-6057 WI-31, D-16).
 *
 * An idle conversation with a large context whose prompt cache has expired
 * re-reads its whole history at full price on the next message. Sending
 * `/compact` first shrinks that history. The door answers 202 at once and
 * works in the background: send `/compact`, poll the transcript's last
 * compact boundary every 2 s until it moves (at most 10 minutes), then send
 * the operator's message. When compaction never finishes the message is sent
 * anyway and an activity entry records it. When the message itself cannot be
 * delivered, an activity entry carries its text, so it is never lost silently.
 *
 * The transcript reader and the message door are injected: they live in the
 * dashboard server, which this lib module may not import.
 */
import { handleConversationMessage } from './conversation-message.js';
import { resolveSessionFile } from './conversation-reads.js';
import type { LegacyConversation as Conversation } from './conversations.js';
import { decodeDoorResponse } from './scheduled-message-delivery.js';

export const COMPACT_POLL_MS = 2_000;
export const COMPACT_TIMEOUT_MS = 10 * 60_000;
export const COMPACT_COMMAND = '/compact';

/** Type `text` into a conversation through the conversation message door. */
export async function sendConversationText(name: string, text: string): Promise<{ ok: boolean; error?: string }> {
  const { status, body } = decodeDoorResponse(
    await handleConversationMessage(name, { message: text }, { resolveSessionFile, generateAiTitle: async () => {}, origin: 'typed' }),
  );
  if (status >= 200 && status < 300) return { ok: true };
  const error = (body as { error?: unknown } | null)?.error;
  return { ok: false, error: typeof error === 'string' ? error : `status ${status}` };
}

export interface CompactAndSendDeps {
  readonly getConversation: (name: string) => Conversation | null;
  readonly isWorking: (conv: Conversation) => Promise<boolean>;
  /** The transcript's last compact boundary (byte offset); null when the transcript cannot be read. */
  readonly boundaryOffset: (conv: Conversation) => Promise<number | null>;
  readonly sendMessage: (name: string, text: string) => Promise<{ ok: boolean; error?: string }>;
  readonly recordTimeout: (conv: Conversation, reason: string) => void;
  /** The operator's message could not be delivered after compaction; record it with its text. */
  readonly recordUndelivered: (conv: Conversation, message: string, error: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export interface CompactAndSendResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
  /** The background run (tests await it); absent when the request was refused. */
  readonly done?: Promise<void>;
}

async function runCompactAndSend(conv: Conversation, message: string, deps: CompactAndSendDeps): Promise<void> {
  const before = await deps.boundaryOffset(conv).catch(() => null);
  const compact = await deps.sendMessage(conv.name, COMPACT_COMMAND).catch((error: unknown) => ({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  }));
  let reason: string | null = compact.ok ? null : `/compact was not sent (${compact.error ?? 'delivery failed'})`;
  if (compact.ok) {
    const deadline = deps.now() + COMPACT_TIMEOUT_MS;
    reason = 'compaction did not finish within 10 minutes';
    while (deps.now() < deadline) {
      await deps.sleep(COMPACT_POLL_MS);
      const offset = await deps.boundaryOffset(conv).catch(() => null);
      if (offset !== null && offset !== before) {
        reason = null;
        break;
      }
    }
  }
  if (reason) deps.recordTimeout(conv, reason);
  const sent = await deps.sendMessage(conv.name, message).catch((error: unknown) => ({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  }));
  if (!sent.ok) deps.recordUndelivered(conv, message, sent.error ?? 'delivery failed');
}

/** Validate and start a compact-and-send; Claude Code conversations only. */
export async function startCompactAndSend(name: string, body: Record<string, unknown>, deps: CompactAndSendDeps): Promise<CompactAndSendResult> {
  const message = typeof body['message'] === 'string' ? body['message'] : '';
  if (!message.trim()) return { status: 400, body: { error: 'message must be a non-empty string' } };
  const conv = deps.getConversation(name);
  if (!conv) return { status: 404, body: { error: 'Conversation not found' } };
  if ((conv.harness ?? 'claude-code') !== 'claude-code') {
    return { status: 400, body: { error: 'Compact and send is only supported for Claude Code conversations' } };
  }
  if (conv.status === 'ended') return { status: 422, body: { error: 'Session has ended — start a new run to interact' } };
  if (await deps.isWorking(conv)) return { status: 409, body: { error: 'The conversation is working; send when it is idle', code: 'working' } };
  const done = runCompactAndSend(conv, message, deps).catch((error: unknown) => {
    console.warn(`[compact-and-send] ${name}: ${error instanceof Error ? error.message : String(error)}`);
  });
  return { status: 202, body: { accepted: true }, done };
}
