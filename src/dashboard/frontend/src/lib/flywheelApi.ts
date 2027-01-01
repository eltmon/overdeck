/**
 * Flywheel page data (PAN-3964). Every read is the server's derived view —
 * `GET /api/flywheel/status` is the same `deriveFlywheelStatus()` that
 * `pan flywheel status` prints — and every action is a POST to the routes
 * that wrap the CLI's own action functions.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import type { FlywheelDerivedStatus } from '@overdeck/contracts';

import { dashboardMutationJsonHeaders } from './wsTransport';
import { conversationMessagesQueryKey } from '../components/chat/useConversationMessagesStream';
import { useComposerStore } from './composerStore';
import { usePageStatusPolling } from './pageStatusPush';
import { pauseAfterFailure } from './readAgain';

export { useMergeTrainConfig, useMergeTrainConfigMutation } from '../components/merge-train/config';

export const FLYWHEEL_CONVERSATION_NAME = 'conv-flywheel';
export const FLYWHEEL_STATUS_QUERY_KEY = ['flywheel', 'status'] as const;
export const FLYWHEEL_CONVERSATION_QUERY_KEY = ['conversation', FLYWHEEL_CONVERSATION_NAME] as const;

/**
 * One run of `conv-flywheel` (PAN-5665). Every run reuses the name, and the
 * rowid can be reused after `vacateConversationName` deletes the old row, so
 * the row's `createdAt` is what tells two runs apart.
 */
export function flywheelRunIdentity(conversation: { id: number; createdAt?: string | null }): string {
  return `${conversation.id}:${conversation.createdAt ?? ''}`;
}

/** Which run's transcript the name-keyed caches of each QueryClient hold. */
const transcriptCacheOwner = new WeakMap<QueryClient, string>();

/**
 * Make `identity` the owner of the `conv-flywheel` caches. When another run
 * (or nobody known) owned them, drop the messages, subagent transcripts and
 * about summary first; reset the run-bound composer state only when a known
 * other run owned it. Returns true when it cleared.
 */
export function claimFlywheelTranscriptCache(queryClient: QueryClient, identity: string): boolean {
  const previous = transcriptCacheOwner.get(queryClient);
  if (previous === identity) return false;
  queryClient.removeQueries({ queryKey: conversationMessagesQueryKey(FLYWHEEL_CONVERSATION_NAME) });
  queryClient.removeQueries({ queryKey: ['conversation-about', FLYWHEEL_CONVERSATION_NAME] });
  if (previous !== undefined) useComposerStore.getState().resetForNewRun(FLYWHEEL_CONVERSATION_NAME);
  transcriptCacheOwner.set(queryClient, identity);
  return true;
}

export type FlywheelAction = 'start' | 'pause' | 'resume' | 'stop' | 'abort' | 'report';

export async function fetchFlywheelStatus(): Promise<FlywheelDerivedStatus> {
  const res = await fetch('/api/flywheel/status');
  // A failed read is "can't reach the server", never "idle".
  if (!res.ok) throw new Error(`GET /api/flywheel/status → ${res.status}`);
  return res.json() as Promise<FlywheelDerivedStatus>;
}

/**
 * `enabled: false` reads the cached status without ever fetching: for a reader
 * on a page where another observer (the app sidebar) already polls this query.
 */
export function useFlywheelStatus({ refetchInterval = 5_000, enabled = true, pauseOnFailure = false }: {
  refetchInterval?: number;
  enabled?: boolean;
  /** After a failed read the next one comes after 30 seconds, not with the interval (PAN-8035). */
  pauseOnFailure?: boolean;
} = {}) {
  // The server announces a new run state or tick (PAN-7355). The Flywheel page and the filter "Flywheel" of Work show more than that, so they poll.
  const announced = usePageStatusPolling('flywheelStatus', refetchInterval);
  return useQuery({
    queryKey: FLYWHEEL_STATUS_QUERY_KEY,
    queryFn: fetchFlywheelStatus,
    ...(refetchInterval >= 30_000 ? announced : pauseOnFailure ? pauseAfterFailure(refetchInterval) : { refetchInterval }),
    enabled,
  });
}

/**
 * The sidebar's `live` marker: true only when the derived run is `running`.
 * The sidebar is on every page, so it polls every 30 s, and not at all while the
 * server announces changes; the Flywheel page's own 5 s observer takes over while
 * the page is open.
 */
export function useFlywheelRunning(): boolean {
  const { data } = useFlywheelStatus({ refetchInterval: 30_000 });
  return data?.run === 'running';
}

/**
 * A failed flywheel action, carrying the route's status and its typed `code`
 * (`FlywheelOrphanSession`, `FlywheelAlreadyRunning`, …). The code is what
 * lets a caller offer the right recovery instead of just showing the message.
 */
export class FlywheelActionHttpError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.name = 'FlywheelActionHttpError';
    this.status = status;
    this.code = code;
  }
}

export async function postFlywheelAction<T = unknown>(action: FlywheelAction, body: unknown = {}): Promise<T> {
  const res = await fetch(`/api/flywheel/${action}`, {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(body),
  });
  const payload = (await res.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
  if (!res.ok) {
    throw new FlywheelActionHttpError(
      typeof payload.error === 'string' ? payload.error : `POST /api/flywheel/${action} → ${res.status}`,
      res.status,
      typeof payload.code === 'string' ? payload.code : null,
    );
  }
  return payload as T;
}

export function useFlywheelAction(action: FlywheelAction) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body?: unknown) => postFlywheelAction(action, body ?? {}),
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: FLYWHEEL_STATUS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: FLYWHEEL_CONVERSATION_QUERY_KEY }),
      ]);
    },
  });
}

/** A span, for the header's elapsed run time: `42m`, `2h 0m`, `3d 4h`. */
export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Relative age for tick/journal timestamps: `42s ago`, `7m ago`, `3h ago`. */
export function formatAge(iso: string, nowMs: number): string {
  const ms = nowMs - Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 90) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 90) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
