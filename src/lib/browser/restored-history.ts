/**
 * Restored back/forward history for freed tabs (PAN-6037, ORCA-55, PRD §5.8).
 *
 * Chromium cannot inject history entries over CDP. When Memory Saver frees a tab,
 * the host saves its history as `{ entries, index }`; after the tab loads again,
 * Chromium's own history holds only `entries[index]`. Back and forward then walk
 * the saved entries with `location.replace`, so Chromium's history does not grow,
 * until a new real navigation truncates the saved forward entries.
 *
 * Pure functions; the host reads `navIndex`/`navLength` from
 * `Page.getNavigationHistory` and performs the returned action.
 */

export interface RestoredHistory {
  readonly entries: readonly string[];
  readonly index: number;
}

/** Chromium's own history for the page: current entry index and entry count. */
export interface LiveHistory {
  readonly navIndex: number;
  readonly navLength: number;
}

export type HistoryAction =
  | { readonly kind: 'real-back' }
  | { readonly kind: 'real-forward' }
  | { readonly kind: 'replace'; readonly url: string }
  | { readonly kind: 'none' };

export function canGoBack(restored: RestoredHistory | null, live: LiveHistory): boolean {
  return live.navIndex > 0 || (live.navIndex === 0 && restored !== null && restored.index > 0);
}

export function canGoForward(restored: RestoredHistory | null, live: LiveHistory): boolean {
  return (
    live.navIndex < live.navLength - 1 ||
    (live.navLength === 1 && restored !== null && restored.index < restored.entries.length - 1)
  );
}

/** What one step back (`-1`) or forward (`1`) does, and the restored history after it. */
export function stepHistory(
  restored: RestoredHistory | null,
  live: LiveHistory,
  delta: -1 | 1,
): { readonly action: HistoryAction; readonly restored: RestoredHistory | null } {
  if (delta === -1) {
    if (live.navIndex > 0) return { action: { kind: 'real-back' }, restored };
    if (restored !== null && restored.index > 0) {
      const index = restored.index - 1;
      return { action: { kind: 'replace', url: restored.entries[index]! }, restored: { ...restored, index } };
    }
    return { action: { kind: 'none' }, restored };
  }
  if (live.navIndex < live.navLength - 1) return { action: { kind: 'real-forward' }, restored };
  if (live.navLength === 1 && restored !== null && restored.index < restored.entries.length - 1) {
    const index = restored.index + 1;
    return { action: { kind: 'replace', url: restored.entries[index]! }, restored: { ...restored, index } };
  }
  return { action: { kind: 'none' }, restored };
}

/** A new real navigation drops the saved forward entries, as a browser drops forward history. */
export function truncateOnNavigation(restored: RestoredHistory): RestoredHistory {
  return { entries: restored.entries.slice(0, restored.index + 1), index: restored.index };
}
