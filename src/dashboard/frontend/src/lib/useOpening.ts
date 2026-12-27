import { useEffect, useRef } from 'react';

/** What a component asks for in this time after it appeared, a person waits for. */
export const OPENING_MS = 5_000;
const OPENED = { headers: { 'x-overdeck-opened': '1' } } as const;

/**
 * PAN-7600: marks the first requests of a page that a person opens, so that the
 * GitHub budget of the server counts them as asked for (`operator-lane-layer.ts`).
 * What an open page refreshes by itself gets no mark, also after a restart of the
 * server. A change of `key`, such as another time window, counts as opening too.
 *
 * Give the result to `fetch` when the request is sent: `fetch(url, opening())`.
 */
export function useOpening(key: string = ''): () => RequestInit | undefined {
  // Until the effect ran, the component is just appearing.
  const since = useRef<number | null>(null);
  useEffect(() => { since.current = Date.now(); }, [key]);
  return () => (since.current === null || Date.now() - since.current < OPENING_MS ? OPENED : undefined);
}
