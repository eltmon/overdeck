/**
 * PAN-8032 NFR-2: a read that failed waits before it asks again. Only the pause
 * or a press asks, never a part of the page that mounts: React Query sets a
 * query without data back to "pending" for it, and a page that shows other
 * parts while it waits then mounts and asks without end (PAN-8029).
 */

/** How long a page waits before it asks again after a read that failed. */
export const READ_AGAIN_MS = 30_000;

interface ReadState { state: { data: unknown; status: string; errorUpdateCount: number } }

/** The last read failed. A query without data is "pending" again while it asks, so its error count tells. */
function lastReadFailed({ state }: ReadState): boolean {
  return state.status === 'error' || (state.data === undefined && state.errorUpdateCount > 0);
}

/** `refetchInterval`: the pause after a failed read, else `interval`. */
export function readAgainInterval(interval: number | false) {
  return (query: ReadState) => (lastReadFailed(query) ? READ_AGAIN_MS : interval);
}

/** Query options: a part of the page that mounts does not ask again after a failed read. */
export const NO_READ_ON_MOUNT_AFTER_FAILURE = {
  retryOnMount: false,
  refetchOnMount: (query: ReadState) => !lastReadFailed(query),
};

/** Query options: the pause after a failed read, else `interval`. */
export function pauseAfterFailure(interval: number | false) {
  return { retry: false as const, ...NO_READ_ON_MOUNT_AFTER_FAILURE, refetchInterval: readAgainInterval(interval) };
}
