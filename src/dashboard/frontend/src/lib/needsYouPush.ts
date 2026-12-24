/**
 * Whether the server pushes the nine feeds behind "Needs you" (PAN-7177).
 *
 * While `pushed` is true, `NeedsYouSync` writes every change into the feeds'
 * own query keys, so no reader of a feed polls. It is false while the event
 * stream is down, after a failed read, and against an older server without
 * `GET /api/needs-you/feeds`; each reader then polls its own route as before.
 */
import { create } from 'zustand';

export const useNeedsYouPush = create<{ pushed: boolean }>(() => ({ pushed: false }));

/** The polling options of one feed's query; `intervalMs` applies while the feeds are not pushed. */
export function useNeedsYouPolling(intervalMs = 5_000): { refetchInterval: number | false; refetchOnWindowFocus: boolean } {
  const pushed = useNeedsYouPush((state) => state.pushed);
  return { refetchInterval: pushed ? false : intervalMs, refetchOnWindowFocus: !pushed };
}
