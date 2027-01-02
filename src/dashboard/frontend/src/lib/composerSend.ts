import type { ComposerCommandResult } from '@overdeck/contracts';
import { toast } from 'sonner';

import { requestMessage, type MessageAnswer } from './messageRequest';

export function isComposerCommandResult(value: unknown): value is ComposerCommandResult {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  switch (candidate.kind) {
    case 'captured':
      return (
        (candidate.status === 'completed' || candidate.status === 'failed') &&
        typeof candidate.command === 'string' &&
        typeof candidate.output === 'string' &&
        typeof candidate.truncated === 'boolean'
      );
    case 'activity':
      return (
        candidate.status === 'accepted' &&
        typeof candidate.command === 'string' &&
        typeof candidate.activityId === 'string' &&
        typeof candidate.message === 'string'
      );
    case 'ui':
      return (
        candidate.status === 'requires_ui' &&
        (candidate.action === 'handoff' || candidate.action === 'fork') &&
        candidate.args !== null &&
        typeof candidate.args === 'object'
      );
    case 'confirmation':
      return (
        candidate.status === 'confirmation_required' &&
        typeof candidate.nonce === 'string' &&
        typeof candidate.consequence === 'string' &&
        (candidate.typedText === undefined || typeof candidate.typedText === 'string')
      );
    case 'terminal-only':
      return candidate.status === 'rejected' && typeof candidate.message === 'string';
    default:
      return false;
  }
}

export interface ComposerCommandConfirmation {
  nonce: string;
  typedText?: string;
}

/**
 * Structured send failure. `status` is the HTTP status when the server
 * answered at all (undefined for network-level failures). `reason` is the
 * server-supplied error text when present. `retryable` is false for
 * deterministic rejections — a 4xx other than 408/429 will fail an identical
 * retry every time, so the outbox must not offer Retry for it (PAN-3117).
 */
export class MessageSendError extends Error {
  readonly status?: number;
  readonly reason?: string;
  readonly retryable: boolean;
  readonly deliveryUnknown: boolean;
  /** Server failure code when present, e.g. 'not-delivered' or 'permission-pending' (PAN-4278). */
  readonly code?: string;
  constructor(message: string, opts: { status?: number; reason?: string; deliveryUnknown?: boolean; retryable?: boolean; code?: string }) {
    super(message);
    this.name = 'MessageSendError';
    this.status = opts.status;
    this.reason = opts.reason;
    this.code = opts.code;
    this.deliveryUnknown = opts.deliveryUnknown ?? (opts.status === undefined || opts.status >= 500 || opts.status === 408);
    this.retryable = opts.retryable ?? (opts.status === undefined
      || opts.status >= 500
      || opts.status === 408
      || opts.status === 429);
  }
}

export interface SendFailureDetails {
  error?: string;
  retryable?: boolean;
  deliveryUnknown?: boolean;
  clientMessageId?: string;
  deliverAs?: 'steer' | 'follow_up';
  code?: string;
}

/** Extract the display reason + retryability the outbox preserves from any send failure. */
export function sendFailureDetails(err: unknown): SendFailureDetails {
  if (err instanceof MessageSendError) {
    return {
      error: err.reason ?? err.message,
      retryable: err.retryable,
      deliveryUnknown: err.deliveryUnknown,
      ...(err.code ? { code: err.code } : {}),
    };
  }
  return { error: err instanceof Error ? err.message : String(err), retryable: true, deliveryUnknown: true };
}

export type ServerCancelOutcome = 'cancelled' | 'delivered' | 'unknown';

const CANCEL_TIMEOUT_MS = 15_000;

/**
 * PAN-5237: ask the server to drop a send that has not reached the agent.
 * Throws on transport or HTTP failure, or an answer without a known outcome.
 */
export async function requestConversationMessageCancel(
  conversationName: string,
  clientMessageId: string,
): Promise<ServerCancelOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CANCEL_TIMEOUT_MS);
  try {
    const res = await fetch(`/api/conversations/${encodeURIComponent(conversationName)}/message/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ clientMessageId }),
    });
    if (!res.ok) throw new Error(`Cancel request failed (${res.status})`);
    const body: unknown = await res.json();
    const outcome = body && typeof body === 'object' && 'outcome' in body ? body.outcome : undefined;
    if (outcome !== 'cancelled' && outcome !== 'delivered' && outcome !== 'unknown') {
      throw new Error('Cancel response did not include an outcome');
    }
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST a message to a conversation (or agent) session. The single source of
 * truth for the send endpoint + payload, used by both the composer's first send
 * (ComposerFooter.handleSubmit), confirmation resubmissions, and the failed-
 * message retry below. Structured command results are returned even when their
 * HTTP status is non-2xx (for example terminal-only rejection), while ordinary
 * transport failures still throw so callers can preserve the text in the retry
 * outbox.
 */
export async function sendConversationMessage(
  conversationName: string,
  message: string,
  agentId?: string,
  deliverAs?: 'steer' | 'follow_up',
  confirmation?: ComposerCommandConfirmation,
  options?: {
    clientMessageId?: string;
    retry?: boolean;
    /** PAN-7710: deliver under this id when its earlier send was refused, instead of repeating the refusal. */
    replaceRefused?: boolean;
    /** PAN-4292: told when the server delivered a requested steer as a normal submit (`steerDegraded`). */
    onSteerDegraded?: (reason: string) => void;
    /** PAN-7275: a server has the message and will deliver it. Comes only over the open socket. */
    onReceived?: () => void;
  },
): Promise<ComposerCommandResult | null> {
  const { onSteerDegraded, onReceived, ...bodyOptions } = options ?? {};
  const endpoint = agentId
    ? `/api/agents/${encodeURIComponent(agentId)}/message`
    : `/api/conversations/${encodeURIComponent(conversationName)}/message`;
  const payload = {
    message,
    ...bodyOptions,
    ...(deliverAs ? { deliverAs } : {}),
    ...(confirmation ? {
      confirmationNonce: confirmation.nonce,
      ...(confirmation.typedText !== undefined
        ? { confirmationText: confirmation.typedText }
        : {}),
    } : {}),
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  try {
    let answer: MessageAnswer;
    try {
      answer = await requestMessage(endpoint, agentId ? null : conversationName, payload, controller.signal, { onReceived });
    } catch (err) {
      // A connection failure cannot prove whether delivery happened. Retry is
      // safe only when the conversation endpoint has a stable receipt identity.
      throw new MessageSendError(
        `Delivery not confirmed: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: !agentId && !!options?.clientMessageId },
      );
    }
    const { status, body } = answer;
    let responseBody: unknown = null;
    if (body) {
      try {
        responseBody = JSON.parse(body);
      } catch {
        responseBody = null;
      }
    }
    if (isComposerCommandResult(responseBody)) return responseBody;
    if (status < 200 || status > 299) {
      const error = responseBody && typeof responseBody === 'object' &&
        'error' in responseBody && typeof responseBody.error === 'string'
        ? responseBody.error
        : body;
      const details = responseBody && typeof responseBody === 'object' ? responseBody as Record<string, unknown> : {};
      const deliveryUnknown = typeof details.deliveryUnknown === 'boolean' ? details.deliveryUnknown
        : status >= 500 || status === 408;
      throw new MessageSendError(
        `${deliveryUnknown ? 'Delivery not confirmed' : 'Failed to send message'} (${status})${error ? `: ${error}` : ''}`,
        { status, reason: error || undefined, deliveryUnknown,
          ...(typeof details.code === 'string' ? { code: details.code } : {}),
          ...(deliveryUnknown && (agentId || !options?.clientMessageId) ? { retryable: false }
            : typeof details.retryable === 'boolean' ? { retryable: details.retryable } : {}),
        },
      );
    }
    // PAN-7886: the conversation is on a machine of somebody else, who reads the message first.
    if (responseBody && typeof responseBody === 'object' && 'waiting' in responseBody && responseBody.waiting === true
      && 'message' in responseBody && typeof responseBody.message === 'string') {
      toast(responseBody.message);
    }
    if (responseBody && typeof responseBody === 'object' && 'steerDegraded' in responseBody
      && typeof responseBody.steerDegraded === 'string') {
      onSteerDegraded?.(responseBody.steerDegraded);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

