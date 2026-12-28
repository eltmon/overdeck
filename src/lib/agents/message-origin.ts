/**
 * Who sends a message Overdeck delivers (PAN-7204).
 *
 * Every delivery goes through `withMessageOrigin`, which records the sender in
 * `message_origins` (src/lib/overdeck/message-origins.ts) before the text is
 * typed. A missing sender never means a person: a delivery is `typed` only when
 * its sender or its caller says that a person wrote it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { UserMessageKind } from '@overdeck/contracts';

import { isInsideHarness, UNNAMED_AGENT } from '../harness-process.js';
import { isOperatorSender, senderFromEnv } from '../terminal-backends/prompt-guard.js';
import type { PromptSender } from '../terminal-backends/types.js';

export type MessageOrigin = UserMessageKind;

export interface MessageOriginInfo {
  origin: MessageOrigin;
  senderId: string | null;
  /** A fixed name for a sender that is no agent or conversation. */
  senderName?: string;
}

/** Callers that pass on what a person answered or typed in the dashboard. */
const TYPED_CALLERS: ReadonlySet<string> = new Set([
  'operator-decision-answer',
  'ask-user-question-answer',
  'planning user message',
  'deft-escalation-answer',
  'deft-menu-answer',
  'plan-action-feedback',
]);

/** Callers that pass on an agent's words, with the name to show for it. */
const AGENT_CALLERS: ReadonlyMap<string, string> = new Map([
  ['review-verdict', 'Review'],
  ['specialist-feedback', 'Review'],
]);

/** The operator and a teammate (`member:…`) are persons; every other sender is an agent. */
export function originOfSender(sender: PromptSender): 'typed' | 'agent' {
  return isOperatorSender(sender) || sender.id.startsWith('member:') ? 'typed' : 'agent';
}

const fromSender = (sender: PromptSender): MessageOriginInfo => ({ origin: originOfSender(sender), senderId: sender.id });

const enclosingOrigin = new AsyncLocalStorage<MessageOriginInfo>();

/**
 * Every delivery inside `run` that names no sender gets this origin. A message
 * to a stopped agent needs it: `resumeAgent` delivers the text without its sender.
 */
export function runWithMessageOrigin<T>(origin: MessageOriginInfo, run: () => Promise<T>): Promise<T> {
  return enclosingOrigin.run(origin, run);
}

export function inferMessageOrigin(caller: string, opts: { origin?: MessageOrigin; sender?: PromptSender }): MessageOriginInfo {
  if (opts.origin) return { origin: opts.origin, senderId: opts.sender?.id ?? null };
  if (opts.sender) return fromSender(opts.sender);
  const enclosing = enclosingOrigin.getStore();
  if (enclosing) return enclosing;
  const source = caller.replace(/^messageAgent:/, '');
  if (source === 'pan-tell') {
    if (!process.env.OVERDECK_AGENT_ID && isInsideHarness(process.env)) return { origin: 'agent', senderId: null, senderName: UNNAMED_AGENT };
    return fromSender(senderFromEnv());
  }
  if (TYPED_CALLERS.has(source)) return { origin: 'typed', senderId: null };
  const senderName = AGENT_CALLERS.get(source);
  if (senderName) return { origin: 'agent', senderId: null, senderName };
  // An agent's first prompt hands the work over.
  if (source.endsWith(':initial-prompt')) return { origin: 'handoff', senderId: null };
  return { origin: 'system', senderId: null };
}

/** The store, loaded on first use: the delivery door must not pull the database into its module graph. */
const originStore = () => import('../overdeck/message-origins.js');

function reportRecordingFailure(session: string, error: unknown): void {
  console.warn(`[message-origin] sender not recorded for ${session}: ${error instanceof Error ? error.message : String(error)}`);
}

/** PAN-7712: a person wrote here, so the conversation is no longer settled. Loaded on first use, like the store. */
async function wakeAfterTypedMessage(session: string): Promise<void> {
  try {
    (await import('../overdeck/conversation-wake.js')).wakeConversation(session);
  } catch (error) {
    console.warn(`[message-origin] ${session} not woken: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function wasDelivered(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return true;
  const { ok, deduplicated } = result as { ok?: boolean; deduplicated?: boolean };
  return ok !== false && deduplicated !== true;
}

/**
 * Records the sender, then delivers. The record comes first because the
 * transcript can show the message before `run` returns; it is removed again
 * when nothing was delivered. A recording failure never stops the delivery.
 * A delivered message from a person takes its conversation out of Settled.
 */
export async function withMessageOrigin<T>(
  session: string,
  text: string,
  info: MessageOriginInfo,
  run: () => Promise<T>,
): Promise<T> {
  let recordId: number | null = null;
  try {
    const { recordMessageOrigin } = await originStore();
    recordId = recordMessageOrigin({
      session,
      text,
      origin: info.origin,
      sender: info.senderId,
      ...(info.senderName ? { senderName: info.senderName } : {}),
    });
  } catch (error) {
    reportRecordingFailure(session, error);
  }

  let delivered = false;
  try {
    const result = await run();
    delivered = wasDelivered(result);
    if (delivered && info.origin === 'typed') await wakeAfterTypedMessage(session);
    return result;
  } finally {
    if (!delivered && recordId !== null) {
      try {
        (await originStore()).forgetMessageOrigin(recordId);
      } catch (error) {
        reportRecordingFailure(session, error);
      }
    }
  }
}
