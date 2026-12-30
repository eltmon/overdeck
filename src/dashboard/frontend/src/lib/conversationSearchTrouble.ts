import { classifyEmbeddingKeyFailure, type EmbeddingKeyFailure } from '@overdeck/contracts';

import type { ConversationSearchStatus } from '../hooks/useConversationSearchStatus';

export type ConversationSearchTrouble =
  | { kind: 'key'; failure: EmbeddingKeyFailure; reason: string }
  | { kind: 'other'; reason: string }
  | { kind: 'watcher'; state: 'restarting' | 'failed'; reason: string };

export const STOPPED_KEY_TEXT: Record<EmbeddingKeyFailure, string> = {
  expired: 'OpenAI API key expired',
  rejected: 'OpenAI API key rejected',
  'no-credit': 'no credit left on the OpenAI API key',
};

/** What keeps search from working, for the card in Settings. A missing key is an offer, not a fault (PAN-8159). */
export function conversationSearchTrouble(status: ConversationSearchStatus | undefined): ConversationSearchTrouble | null {
  if (!status?.enabled || status.unavailableKind === 'no-key') return null;
  if (!status.available) return { kind: 'other', reason: status.unavailableReason ?? 'embedding provider unavailable' };

  const health = status.health;
  if (health?.lastErrorAt && (!health.lastSuccessAt || health.lastErrorAt > health.lastSuccessAt)) {
    const reason = health.lastErrorReason ?? 'recent embedding failures';
    const failure = classifyEmbeddingKeyFailure(reason);
    return failure ? { kind: 'key', failure, reason } : { kind: 'other', reason };
  }
  // PAN-3915: once the watcher runs again, its last error is history.
  const watcher = health?.watcher;
  if (watcher?.state === 'restarting' || watcher?.state === 'failed') {
    return { kind: 'watcher', state: watcher.state, reason: watcher.lastErrorReason ?? 'unknown error' };
  }
  return null;
}

/**
 * The failure of a key that worked before and stopped, for the strip above the app. Search is on by
 * default, so a key that never worked says nothing about what the user wants. Chunks in the index
 * survive a restart; the last embedding does not.
 */
export function stoppedKey(status: ConversationSearchStatus | undefined): EmbeddingKeyFailure | null {
  const trouble = conversationSearchTrouble(status);
  if (!status || trouble?.kind !== 'key') return null;
  return status.chunkCount > 0 || status.health?.lastEmbedSuccessAt ? trouble.failure : null;
}

/** OpenAI embedded text after the last failure, so the key works. An indexing run with nothing to embed does not count. */
export function searchWorksAgain(status: ConversationSearchStatus | undefined): boolean {
  const health = status?.health;
  return Boolean(health?.lastEmbedSuccessAt && (!health.lastErrorAt || health.lastEmbedSuccessAt >= health.lastErrorAt));
}
