// The outside file open in the dialog (PAN-7858), where no deck can hold a tab:
// the phone page, a separate window, or the `/open` address. OutsideFileHost shows it.
import { create } from 'zustand'

export interface OutsideFileTarget {
  /** `outside:<folder>` */
  rootId: string
  /** The file name in that folder. */
  path: string
}

interface OutsideFileStore {
  target: OutsideFileTarget | null
  open(target: OutsideFileTarget): void
  close(): void
}

export const useOutsideFileStore = create<OutsideFileStore>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}))
