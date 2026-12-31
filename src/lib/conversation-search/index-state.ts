/**
 * What the transcript index looked like when a search found no conversation
 * (PAN-3771). Shared by the palette route, the CLI and MCP so an empty result
 * reads differently depending on why it's empty, instead of the same
 * "No sessions found." whatever the cause.
 */

/** What the transcript index looked like when a search found no conversation (PAN-3771). */
export interface ConversationIndexState {
  enabled: boolean;
  available: boolean;
  unavailableReason: string | null;
  chunkCount: number;
  indexedFileCount: number;
  lastIndexedAt: string | null;
  /** The last embedding failure's reason, only when it is newer than the last success. */
  recentFailure: string | null;
}

/** The subset of GET /api/settings/conversation-search/status this module reads. */
export interface ConversationSearchStatusLike {
  enabled: boolean;
  available?: boolean;
  unavailableReason?: string | null;
  chunkCount?: number;
  indexedFileCount?: number;
  lastIndexedAt?: string | null;
  health?: { lastErrorAt: string | null; lastErrorReason: string | null; lastSuccessAt: string | null } | null;
}

export function toConversationIndexState(status: ConversationSearchStatusLike): ConversationIndexState {
  const health = status.health ?? null;
  const recentFailure =
    health?.lastErrorAt != null && (health.lastSuccessAt == null || health.lastErrorAt > health.lastSuccessAt)
      ? health.lastErrorReason
      : null;
  return {
    enabled: status.enabled,
    available: status.available ?? false,
    unavailableReason: status.unavailableReason ?? null,
    chunkCount: status.chunkCount ?? 0,
    indexedFileCount: status.indexedFileCount ?? 0,
    lastIndexedAt: status.lastIndexedAt ?? null,
    recentFailure,
  };
}

export function isConversationIndexState(value: unknown): value is ConversationIndexState {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['enabled'] === 'boolean' &&
    typeof v['available'] === 'boolean' &&
    typeof v['chunkCount'] === 'number' &&
    typeof v['indexedFileCount'] === 'number'
  );
}

export function describeEmptyConversationSearch(
  query: string,
  state: ConversationIndexState | null | undefined,
): string {
  const q = query.trim();
  if (state == null) {
    return `No conversations matched "${q}".`;
  }
  if (!state.enabled) {
    return `No conversations matched "${q}". Transcript search is off (conversationSearch.enabled is false in ~/.overdeck/config.yaml), so only conversation titles were searched.`;
  }
  if (!state.available) {
    const reason = state.unavailableReason ?? 'reason unknown';
    return `No conversations matched "${q}". Transcript search is unavailable (${reason}), so only conversation titles were searched.`;
  }
  if (state.chunkCount === 0) {
    return `No conversations matched "${q}". The transcript index is empty; it fills in the background while the dashboard runs, so only conversation titles were searched.`;
  }
  if (state.recentFailure) {
    return `No conversations matched "${q}" in ${state.chunkCount.toLocaleString('en-US')} indexed transcript chunks. The last embedding call failed (${state.recentFailure}), so meaning-based matches may be missing.`;
  }
  return `No conversations matched "${q}" in ${state.chunkCount.toLocaleString('en-US')} indexed transcript chunks from ${state.indexedFileCount.toLocaleString('en-US')} transcripts.`;
}

/** The text of `conversationCoverage` in a search answer (PAN-2649); null when nothing is missing or an older dashboard answered. */
export function missingHarnessText(value: unknown): string | null {
  const text = value && typeof value === 'object' ? (value as { text?: unknown }).text : null;
  return typeof text === 'string' ? text : null;
}
