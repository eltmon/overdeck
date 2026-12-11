/**
 * PAN-6050 WI-15 (P14 D-16): the spelling of each native tab's last right-click, from desktop
 * main. P3's page menu reads it when it opens for a native tab; nothing here holds page text
 * beyond the one word under the pointer.
 */
import { create } from 'zustand'

export interface NativeSpelling {
  /** Empty when the right-click was not on a misspelled word. */
  readonly misspelledWord: string
  readonly suggestions: readonly string[]
}

interface NativeSpellingState {
  readonly byTab: Readonly<Record<string, NativeSpelling>>
  readonly set: (tabId: string, spelling: NativeSpelling) => void
}

export const useNativeSpellingStore = create<NativeSpellingState>((set) => ({
  byTab: {},
  set: (tabId, spelling) => set((state) => ({ byTab: { ...state.byTab, [tabId]: spelling } })),
}))
