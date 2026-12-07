/**
 * The app-level browser extension dialogs (PAN-6048 §6): `Add browser extension…` from the command
 * palette and the pane's `Add from Chrome Web Store…` open the Web Store add dialog; one host,
 * mounted in main.tsx, renders it over whatever page is showing.
 */
import { create } from 'zustand'

interface ExtensionDialogState {
  /** Open with the Web Store add dialog, for this profile. */
  addProfileId: string | null
  openAdd: (profileId?: string) => void
  close: () => void
}

export const useExtensionDialogs = create<ExtensionDialogState>((set) => ({
  addProfileId: null,
  openAdd: (profileId = 'default') => set({ addProfileId: profileId }),
  close: () => set({ addProfileId: null }),
}))
