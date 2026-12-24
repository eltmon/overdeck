/**
 * Which small status answers the server pushes (PAN-7177).
 *
 * While a name is in `pushed`, `PageStatusSync` writes its changes into the
 * readers' own query key, so no reader polls. The set is empty while the event
 * stream is down, after a failed read, and against an older server without
 * `GET /api/page-status`; it lacks a status that the server cannot read just now
 * or that this caller may not read. Each reader then polls its own route. A
 * hidden tab keeps the set, although nothing is pushed to it: its polls rest
 * anyway, and it reads all of them in one request when it is shown.
 */
import { create } from 'zustand';

export const usePageStatusPush = create<{ pushed: ReadonlySet<string> }>(() => ({ pushed: new Set() }));

export const isPageStatusPushed = (name: string): boolean => usePageStatusPush.getState().pushed.has(name);

/** The polling options of one status query; `intervalMs` applies while the status is not pushed. */
export function usePageStatusPolling<T>(name: string, intervalMs: T): { refetchInterval: T | false; refetchOnWindowFocus: boolean } {
  const pushed = usePageStatusPush((state) => state.pushed.has(name));
  return { refetchInterval: pushed ? false : intervalMs, refetchOnWindowFocus: !pushed };
}
