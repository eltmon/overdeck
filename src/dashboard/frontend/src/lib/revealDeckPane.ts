/** Focus a tab and make it visible in the deck's current split, without restoring old geometry. */
import { useDeckLayoutStore } from './deckLayoutStore';
import { collectLeafIds, hasLeaf, leafCount, replaceLeaf } from './paneLayout';
import { usePanesStore } from './panesStore';

export function revealDeckPane(deckKey: string, paneId: string): void {
  const panes = usePanesStore.getState();
  if (!panes.panesByWorkspace[deckKey]?.some(pane => pane.paneId === paneId)) return;
  const layouts = useDeckLayoutStore.getState();
  const layout = layouts.getLayout(deckKey);
  if (layout && leafCount(layout) > 1 && !hasLeaf(layout, paneId)) {
    const leaves = collectLeafIds(layout);
    const active = panes.activePaneByWorkspace[deckKey];
    const focus = leaves.includes(active) ? active : leaves[0];
    if (focus) layouts.setLayout(deckKey, replaceLeaf(layout, focus, paneId));
  }
  panes.setActivePane(deckKey, paneId);
}
