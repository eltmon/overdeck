/** What a pane's text says about its provider, for `derived-issue-state.ts`. */
import type { BackendPane } from '@overdeck/contracts';

/** Pane text that means the provider, not the agent, is the problem. */
const API_ERROR_PATTERNS = [
  /\b429\b/,
  /rate.?limit/i,
  /overloaded_error/i,
  /api error/i,
  /provider (?:error|failure)/i,
  /upstream connect error/i,
];

export function paneLooksLikeApiError(text: string): boolean {
  return API_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * The tail of a pane's output, for the `api-error` attention state.
 *
 * Only the tmux fallback can answer today: a tmux pane id IS its session name,
 * so `capture-pane` reads it directly. A Herdr pane needs the adapter's
 * `observe` stream — until then a Herdr pane reports no text and `api-error`
 * simply does not fire for it.
 */
export async function readTmuxPaneText(pane: BackendPane): Promise<string> {
  // Only the tmux fallback writes the session name into BOTH `id` and
  // `terminalId`; a Herdr pane's terminalId is its own handle. Matching on the
  // id's shape would shell out to `capture-pane` for a Herdr pane whose
  // adapter happened to reuse a session-like name.
  if (pane.terminalId !== pane.id) return '';
  try {
    const { capturePane } = await import('../tmux.js');
    return await capturePane(pane.id, 40);
  } catch {
    return '';
  }
}
