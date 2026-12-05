/**
 * A Codex conversation's failed last turn as a `providerError` (PAN-5633 WI-3).
 *
 * Codex records a failed turn in its rollout as a `task_complete` carrying
 * `error` (read by `readCodexLastTurn`). The conversation list turns it into the
 * same `ConversationProviderError` Claude Code rows use, so the Agents Live view
 * shows it as a Needs-you row with an operator sentence instead of raw text.
 *
 * Healing rule: an auth failure older than the last write of
 * `~/.codex/auth.json` is recovered — someone signed in again after it, and the
 * running app-server re-reads the shared store, so a new message resumes.
 */
import {
  readCodexLastTurn,
  type CodexRolloutRateLimits,
  type CodexRolloutRateLimitWindow,
  type CodexTurnFailure,
} from '../conversations/codex-thread-status.js';
import type { ConversationProviderError, ConversationUsageLimit } from './conversation-provider-error.js';
import { parseTryAgainText } from './limit-reset-text.js';

const MESSAGE_MAX = 300;

function operatorMessage(failure: CodexTurnFailure, authRecovered: boolean): string {
  switch (failure.kind) {
    case 'auth':
      return authRecovered
        ? `Codex sign-in is fixed. Send a message to resume. Last error: ${failure.message}`
        : `Codex sign-in failed. Re-authenticate from the Codex banner. Last error: ${failure.message}`;
    case 'context-window':
      return `The context window is full and compaction failed. Hand this conversation off to a new one. Last error: ${failure.message}`;
    default:
      return failure.message;
  }
}

function windowName(minutes: number | null): string | null {
  if (minutes === 300) return 'five_hour';
  if (minutes === 10080) return 'seven_day';
  return null;
}

function limitVariant(reachedType: string | null): ConversationUsageLimit['variant'] {
  if (reachedType === 'workspace_owner_usage_limit_reached' || reachedType === 'workspace_member_usage_limit_reached') {
    return 'workspace-cap';
  }
  if (reachedType?.endsWith('_credits_depleted')) return 'credits-depleted';
  return null;
}

/**
 * PAN-6057: the reset of a Codex usage limit. The rollout window at 100 % is
 * exact (the latest one when both are full); the "try again at 2:48 PM" text
 * is the fallback. Model-scoped limits (GPT-5.3-Codex-Spark) appear only
 * here, never in the plan-usage snapshot.
 */
export function codexUsageLimit(failure: CodexTurnFailure, rateLimits: CodexRolloutRateLimits | null): ConversationUsageLimit {
  const variant = limitVariant(rateLimits?.rateLimitReachedType ?? null);
  const full = [rateLimits?.primary, rateLimits?.secondary]
    .filter((window): window is CodexRolloutRateLimitWindow => !!window && window.usedPercent >= 100 && window.resetsAt !== null)
    .sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
  if (full) {
    return {
      resetsAt: new Date(full.resetsAt! * 1000).toISOString(),
      window: windowName(full.windowMinutes),
      source: 'rollout-rate-limits',
      variant,
    };
  }
  const at = new Date(failure.at);
  const fromText = Number.isNaN(at.getTime()) ? null : parseTryAgainText(failure.message, at);
  return { resetsAt: fromText, window: null, source: fromText ? 'message-text' : null, variant };
}

export function codexProviderErrorFromFailure(
  failure: CodexTurnFailure,
  nativeAuthMtimeMs: number | null,
  rateLimits: CodexRolloutRateLimits | null = null,
): ConversationProviderError {
  const isAuth = failure.kind === 'auth';
  const authRecovered = isAuth && nativeAuthMtimeMs !== null && nativeAuthMtimeMs > Date.parse(failure.at);
  return {
    message: operatorMessage(failure, authRecovered).slice(0, MESSAGE_MAX),
    at: failure.at,
    status: null,
    code: failure.code,
    usageLimit: failure.kind === 'usage-limit' ? codexUsageLimit(failure, rateLimits) : null,
    kind: failure.kind,
    ...(isAuth ? { authRecovered } : {}),
  };
}

/** The rollout's newest turn as a providerError; null when it did not fail or cannot be read. */
export async function readCodexConversationProviderError(
  rolloutPath: string,
  nativeAuthMtimeMs: number | null,
): Promise<ConversationProviderError | null> {
  try {
    const { failure, rateLimits } = await readCodexLastTurn(rolloutPath);
    return failure ? codexProviderErrorFromFailure(failure, nativeAuthMtimeMs, rateLimits ?? null) : null;
  } catch {
    return null;
  }
}
