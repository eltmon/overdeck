/**
 * Open state for the new-conversation options dialog (PAN-4486). The sidebar
 * split button and the command palette open it; one host mounted in main.tsx
 * renders it, so it outlives the menu that opened it.
 */
import { create } from 'zustand';

/** What the dialog opens with. Every field stays editable. */
export interface NewConversationPreset {
  /** A yaml key or a display name (resolved by the dialog, D7). */
  projectKey?: string;
  /** The working directory; the project's folder without it. */
  cwd?: string;
  issueId?: string;
  /** The first message. */
  message?: string;
}

interface NewConversationDialogState {
  open: boolean;
  preset: NewConversationPreset;
  openDialog: (preset?: NewConversationPreset) => void;
  close: () => void;
}

export const useNewConversationDialogStore = create<NewConversationDialogState>((set) => ({
  open: false,
  preset: {},
  openDialog: (preset) => set({ open: true, preset: preset ?? {} }),
  close: () => set({ open: false, preset: {} }),
}));

export function openNewConversationDialog(preset?: NewConversationPreset): void {
  useNewConversationDialogStore.getState().openDialog(preset);
}
