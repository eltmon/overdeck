// The xBRIEF file open by path (PAN-7058), for a plan with no explorer root in
// this deck. XBriefFileHost shows it in any window; the read goes through
// `pan.readFileAtPath`, so the file-access limits are the server's.
import { create } from 'zustand';

export interface XbriefFileTarget {
  /** Absolute path on the server's disk. */
  path: string;
  /** Show the JSON text instead of the plan viewer. */
  json?: boolean;
}

interface XbriefFileState {
  target: XbriefFileTarget | null;
  open(target: XbriefFileTarget): void;
  close(): void;
}

export const useXbriefFileStore = create<XbriefFileState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}));
