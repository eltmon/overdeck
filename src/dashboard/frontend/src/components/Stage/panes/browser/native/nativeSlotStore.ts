/**
 * PAN-6050 WI-9: where each native tab's guest belongs on screen. A pane showing a native tab
 * registers its measured slot here; the webview host layer positions the tab's `<webview>`
 * over it, or off screen when no pane shows it (D-4).
 */
import { create } from 'zustand'

export interface NativeSlotRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

interface NativeSlotState {
  readonly slots: Readonly<Record<string, NativeSlotRect>>
  readonly setSlot: (tabId: string, rect: NativeSlotRect | null) => void
}

const sameRect = (a: NativeSlotRect | undefined, b: NativeSlotRect) =>
  a !== undefined && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height

export const useNativeSlotStore = create<NativeSlotState>((set) => ({
  slots: {},
  setSlot: (tabId, rect) =>
    set((state) => {
      if (rect === null) {
        if (!(tabId in state.slots)) return state
        const { [tabId]: _removed, ...rest } = state.slots
        return { slots: rest }
      }
      if (sameRect(state.slots[tabId], rect)) return state
      return { slots: { ...state.slots, [tabId]: rect } }
    }),
}))
