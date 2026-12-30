/**
 * The history entry of the issue drawer (PAN-8027). Opening the drawer adds one entry, so Back closes it and
 * leaves the page alone. Another issue or tab in the open drawer, and closing it, replace that entry.
 *
 * An import leaf: `store` uses it.
 */
import { currentDeckPath, readDeckHistoryEntry } from './deckHistory';
import { withoutTranscriptReturn } from './transcriptReturn';

/** `history.state.overdeckDrawer`; valid only while `path` is the current address: a push copies the state. */
interface DrawerVisit {
  path: string;
  /** The address of the page behind the drawer. */
  base: string;
}

function readVisit(): DrawerVisit | null {
  const visit = (window.history.state as { overdeckDrawer?: Partial<DrawerVisit> } | null)?.overdeckDrawer;
  return visit && typeof visit.base === 'string' && visit.path === currentDeckPath() ? (visit as DrawerVisit) : null;
}

/** Write the drawer's address. Closing returns to the address that the page had when the drawer opened. */
export function writeDrawerAddress(path: string, visit: 'open' | 'change' | 'close'): void {
  const current = readVisit();
  const deck = readDeckHistoryEntry();
  const target = visit === 'close' ? current?.base ?? path : path;
  const base = visit === 'open' ? currentDeckPath() : current?.base;
  const state = {
    ...(window.history.state as object | null),
    overdeckDrawer: base === undefined ? undefined : { path: target, base } satisfies DrawerVisit,
    // Without its new path the entry is not valid: Back and Forward would show the Home pane instead of this one.
    ...(deck ? { overdeckDeck: { ...deck, path: target } } : {}),
  };
  // An entry that this module added and closed again shows only the page: the next open takes it.
  const reuse = current !== null && current.path === current.base;
  if (visit === 'open' && !reuse) window.history.pushState(withoutTranscriptReturn(state), '', target);
  else window.history.replaceState(state, '', target);
}
