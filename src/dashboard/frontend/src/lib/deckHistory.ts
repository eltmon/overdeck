/** Dashboard visits. This import leaf deliberately knows nothing about the pane store. */
import { withoutTranscriptReturn } from './transcriptReturn';

export type DeckHistoryMode = 'push' | 'replace' | 'restore';
export interface DeckHistoryEntry {
  version: 1;
  deckKey: string;
  paneId: string;
  viewMode?: 'conversation' | 'terminal' | 'findings';
  path: string;
}

export interface HistoryPane {
  paneId: string;
  paneType: string;
  conversationId?: string;
  issueId?: string;
  viewMode?: DeckHistoryEntry['viewMode'];
}
export interface PaneNavigation {
  deckKey: string;
  pane: HistoryPane | undefined;
  previous: HistoryPane | undefined;
  mode: DeckHistoryMode;
}
const listeners = new Set<(event: PaneNavigation) => void>();
export function subscribePaneNavigation(listener: (event: PaneNavigation) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function publishPaneNavigation(deckKey: string, pane: HistoryPane | undefined, previous?: HistoryPane, origin = mode): void {
  if (pane?.paneId === previous?.paneId && pane?.viewMode === previous?.viewMode) return;
  for (const listener of listeners) listener({ deckKey, pane, previous, mode: origin });
}

let mode: DeckHistoryMode = 'push';

export function withDeckHistoryMode<T>(next: DeckHistoryMode, action: () => T): T {
  const previous = mode;
  mode = next;
  try { return action(); } finally { mode = previous; }
}

export function currentDeckHistoryMode(): DeckHistoryMode { return mode; }
export function currentDeckPath(): string {
  return window.location.pathname + window.location.search + window.location.hash;
}

export function readDeckHistoryEntry(state: unknown = window.history.state, path = currentDeckPath()): DeckHistoryEntry | null {
  if (!state || typeof state !== 'object' || !('overdeckDeck' in state)) return null;
  const entry = state.overdeckDeck;
  if (!entry || typeof entry !== 'object') return null;
  const value = entry as Partial<DeckHistoryEntry>;
  if (value.version !== 1 || typeof value.deckKey !== 'string' || !value.deckKey
    || typeof value.paneId !== 'string' || !value.paneId || value.path !== path
    || (value.viewMode !== undefined && !['conversation', 'terminal', 'findings'].includes(value.viewMode))) return null;
  if (!/^\/(conv|command-deck)(\/|$)/.test(path)) return null;
  return value as DeckHistoryEntry;
}

/**
 * PAN-7480 D-6: this visit has followed its issue link. A reload and Back meet the same entry again and must not
 * follow it a second time. The path is part of the mark, because a push copies the state to the next entry.
 */
export function isLinkFollowed(): boolean {
  const state: unknown = window.history.state;
  return !!state && typeof state === 'object' && 'overdeckLinkFollowed' in state && state.overdeckLinkFollowed === currentDeckPath();
}
export function markLinkFollowed(): void {
  window.history.replaceState({ ...window.history.state, overdeckLinkFollowed: currentDeckPath() }, '');
}

export function sameDeckDestination(a: DeckHistoryEntry, b: DeckHistoryEntry): boolean {
  return a.deckKey === b.deckKey && a.paneId === b.paneId
    && (a.viewMode ?? 'conversation') === (b.viewMode ?? 'conversation');
}

/** Preserve other history consumers' keys. Alias enrichment replaces the same pane visit. */
export function writeDeckDestination(path: string, entry?: DeckHistoryEntry, origin = mode): void {
  if (origin === 'restore') return;
  const current = readDeckHistoryEntry();
  const same = entry && current ? sameDeckDestination(entry, current) : path === currentDeckPath();
  const state = { ...window.history.state, overdeckDeck: entry };
  if (origin === 'replace' || same) window.history.replaceState(state, '', path);
  else window.history.pushState(withoutTranscriptReturn(state), '', path);
}
