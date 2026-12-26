// The xBRIEF file open by path (PAN-7058), for a plan with no explorer root in
// this deck. XBriefFileHost shows it in any window; the read goes through
// `pan.readFileAtPath`, so the file-access limits are the server's.
import { toast } from 'sonner';
import { create } from 'zustand';
import { hasPlanDraft, pathDraftKey } from '../components/xbrief/planDrafts';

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

export const useXbriefFileStore = create<XbriefFileState>((set, get) => ({
  target: null,
  // An agent or `pan open` can replace the plan on screen, so its edits stay for the next time it opens.
  open: (target) => {
    const was = get().target?.path;
    if (was !== undefined && was !== target.path && hasPlanDraft(pathDraftKey(was))) {
      toast(`Your unsaved edits to ${was} are kept. Open it again to continue.`);
    }
    set({ target });
  },
  close: () => set({ target: null }),
}));
