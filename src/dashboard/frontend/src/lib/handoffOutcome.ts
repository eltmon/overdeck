/**
 * PAN-7121 FR-7: tell the operator when a handoff accepted by the server later
 * failed and its conversation row was removed.
 *
 * Reads the new conversation by name (a removed row's numeric id can be
 * reused). A 410 carries the server's reason; a 404 means the row is gone and
 * the reason was lost, for example to a dashboard restart. A 200 whose fork has
 * finished or failed ends the watch: the row exists and shows its own state.
 * Any other answer or a network error is read again until `timeoutMs`.
 */
import { fetchWithTimeout } from './apiFetch';

export function watchHandoffOutcome(
  name: string,
  onFailed: (message: string) => void,
  { pollMs = 3000, timeoutMs = 900_000 }: { pollMs?: number; timeoutMs?: number } = {},
): () => void {
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const check = async (): Promise<void> => {
    if (stopped) return;
    try {
      const response = await fetchWithTimeout(`/api/conversations/${encodeURIComponent(name)}`);
      if (stopped) return;
      if (response.status === 410 || response.status === 404) {
        const body = response.status === 410 ? await response.json().catch(() => null) as { error?: string } | null : null;
        stopped = true;
        onFailed(body?.error ?? 'The new conversation no longer exists.');
        return;
      }
      if (response.ok) {
        const conv = await response.json().catch(() => null) as { forkStatus?: string | null } | null;
        if (conv && (conv.forkStatus == null || conv.forkStatus === 'failed')) {
          stopped = true;
          return;
        }
      }
    } catch {
      // Read again on the next tick.
    }
    if (!stopped && Date.now() + pollMs <= deadline) timer = setTimeout(() => { void check(); }, pollMs);
  };

  timer = setTimeout(() => { void check(); }, pollMs);
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}
