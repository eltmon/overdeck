/**
 * The phone's floating mini player (PAN-6051 D-8): which tab floats over the `/m` screens. One
 * tab floats at a time and nothing is persisted: a reload ends the float.
 */
import { create } from 'zustand';

interface MobileBrowserFloatState {
  readonly tabId: string | null;
  readonly float: (tabId: string) => void;
  readonly close: () => void;
}

export const useMobileBrowserFloat = create<MobileBrowserFloatState>((set) => ({
  tabId: null,
  float: (tabId) => set({ tabId }),
  close: () => set({ tabId: null }),
}));
