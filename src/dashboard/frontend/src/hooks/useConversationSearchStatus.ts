import { useQuery } from '@tanstack/react-query';
import type { EmbeddingKeySource } from '@overdeck/contracts';
import { usePageStatusPolling } from '../lib/pageStatusPush';

export interface ConversationSearchWatcherHealthState {
  /** `failed`: restarts stopped after repeated failures (circuit breaker). */
  state: 'running' | 'restarting' | 'failed';
  restarts: number;
  lastErrorAt: string | null;
  lastErrorReason: string | null;
  nextRestartAt: string | null;
}

export interface ConversationSearchHealthState {
  lastErrorAt: string | null;
  lastErrorReason: string | null;
  lastSuccessAt: string | null;
  /** The last call that did embed text; `lastSuccessAt` also moves when there was nothing to embed (PAN-8159). */
  lastEmbedSuccessAt: string | null;
  /** Transcript watcher state (PAN-3915); null while no watcher runs. */
  watcher?: ConversationSearchWatcherHealthState | null;
}

export interface ConversationSearchStatus {
  enabled: boolean;
  available: boolean;
  unavailableReason?: string | null;
  /** Search is on and only the OpenAI key is missing (PAN-8159). */
  unavailableKind?: 'no-key';
  dbPath: string;
  chunkCount: number;
  indexedFileCount: number;
  lastIndexedAt: string | null;
  /** Embedding provider in use; present when available (PAN-6733). */
  provider?: 'openai';
  /** Where the key came from; never the key itself (PAN-6733). */
  apiKeySource?: EmbeddingKeySource;
  health?: ConversationSearchHealthState;
  /** PAN-2649: every harness, with its transcript folders and how much of it is indexed. */
  harnesses?: Array<{ harness: string; name: string; folders: string[]; state: string; missing: boolean }>;
}

export async function fetchConversationSearchStatus(): Promise<ConversationSearchStatus> {
  const res = await fetch('/api/settings/conversation-search/status');
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed to fetch conversation search status (${res.status}): ${body}`);
  }
  return res.json();
}

export function useConversationSearchStatus() {
  return useQuery<ConversationSearchStatus>({
    queryKey: ['conversation-search-status'],
    queryFn: fetchConversationSearchStatus,
    ...usePageStatusPolling('conversationSearch', 60_000),
    staleTime: 30_000,
  });
}
