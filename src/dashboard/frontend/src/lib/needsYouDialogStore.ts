/**
 * PAN-8220: which Needs-you item the dialog shows. It holds data only and imports types only, so the
 * Needs-you selector can open the dialog without an import cycle.
 */
import type { NeedsYouListItem } from '@overdeck/contracts';
import { create } from 'zustand';

export type NeedsYouDialogItem = Pick<NeedsYouListItem, 'key' | 'decision'>;

interface NeedsYouDialogState {
  item: NeedsYouDialogItem | null;
  close: () => void;
}

export const useNeedsYouDialogStore = create<NeedsYouDialogState>((set) => ({
  item: null,
  close: () => set({ item: null }),
}));

export function openNeedsYouDialog({ key, decision }: NeedsYouDialogItem): void {
  useNeedsYouDialogStore.setState({ item: { key, ...(decision ? { decision } : {}) } });
}
