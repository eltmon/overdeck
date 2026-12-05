/**
 * PAN-6057 WI-32 (D-15): compact-and-send for an idle Claude Code
 * conversation whose prompt cache has expired. When the context is large
 * (≥ 200 000 tokens) and the last turn is more than 60 minutes old, the next
 * message re-reads the whole history at full price; the composer offers to
 * send /compact first. The toggle defaults to Keep, so Enter never compacts
 * unless the operator chose Compact.
 */
import { useCallback, useState } from 'react';
import type { ContextWindowSnapshot } from '../../lib/contextWindow';
import { formatContextWindowTokens } from '../../lib/contextWindow';
import type { IdleCompactionMode } from '../plan-usage/useUsageSettings';
import { useNow } from '../plan-usage/useNow';

export const COMPACT_SEND_MIN_TOKENS = 200_000;
export const PROMPT_CACHE_TTL_MS = 60 * 60_000;

export interface CompactAndSendOffer {
  offer: boolean;
  /** "250k" */
  tokensLabel: string;
  compact: boolean;
  setCompact: (compact: boolean) => void;
  /** POST the message through compact-and-send; resolves with the route's error, or null. */
  send: (message: string) => Promise<string | null>;
}

export function shouldOfferCompactAndSend(input: {
  idleCompaction: IdleCompactionMode;
  harness: string | null | undefined;
  isWorking: boolean;
  usage: ContextWindowSnapshot | null;
  nowMs: number;
}): boolean {
  const { idleCompaction, harness, isWorking, usage, nowMs } = input;
  if (idleCompaction === 'never' || (harness ?? 'claude-code') !== 'claude-code' || isWorking || !usage) return false;
  if (usage.usedTokens < COMPACT_SEND_MIN_TOKENS || !usage.lastTurnAt) return false;
  const lastTurn = Date.parse(usage.lastTurnAt);
  return !Number.isNaN(lastTurn) && nowMs - lastTurn > PROMPT_CACHE_TTL_MS;
}

export function useCompactAndSend(input: {
  conversationName: string;
  idleCompaction: IdleCompactionMode;
  harness: string | null | undefined;
  isWorking: boolean;
  usage: ContextWindowSnapshot | null;
}): CompactAndSendOffer {
  const { conversationName, idleCompaction, harness, isWorking, usage } = input;
  const nowMs = useNow();
  // The Compact choice holds for one conversation and one last turn; a new turn starts from Keep.
  const turnKey = `${conversationName}:${usage?.lastTurnAt ?? ''}`;
  const [compactFor, setCompactFor] = useState<string | null>(null);
  const offer = shouldOfferCompactAndSend({ idleCompaction, harness, isWorking, usage, nowMs });
  const setCompact = useCallback((on: boolean) => setCompactFor(on ? turnKey : null), [turnKey]);
  const send = useCallback(async (message: string): Promise<string | null> => {
    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(conversationName)}/compact-and-send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message }),
      });
      if (res.ok) return null;
      const body = await res.json().catch(() => null) as { error?: string } | null;
      return body?.error ?? `HTTP ${res.status}`;
    } catch {
      return 'Could not reach the dashboard';
    }
  }, [conversationName]);
  return { offer, tokensLabel: formatContextWindowTokens(usage?.usedTokens ?? 0), compact: offer && compactFor === turnKey, setCompact, send };
}
