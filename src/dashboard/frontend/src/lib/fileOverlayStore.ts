// The file open over the page (PAN-7869), where no Stage pane is beside the
// conversation: a popout window, an issue drawer, the phone page.
import { toast } from 'sonner';
import { create } from 'zustand';
import { isPaneDirty } from '../components/Stage/paneWindows/dirtyPanes';

/** The pane id of the editor in the overlay, also its key in `dirtyPanes`. */
export const FILE_OVERLAY_PANE_ID = 'file-overlay';

export interface FileProblem {
  message: string;
  /** The server's error code. `FILE_NOT_FOUND`: no program can open it either. */
  code?: string;
}

export interface FileOverlayTarget {
  /** Absolute path on the server's disk, without a `:line` suffix. */
  path: string;
  label: string;
  /** The conversation that Cite in the Preview adds to. */
  citeConversationName?: string | null;
  /** Overdeck cannot show this file: say why instead of opening the editor. */
  problem?: FileProblem;
}

interface FileOverlayState {
  target: FileOverlayTarget | null;
  /** Refused, with a message, while another file has unsaved text. */
  open(target: FileOverlayTarget): void;
  /** Closes without a question; `FileOverlay` asks first when there is unsaved text. */
  close(): void;
}

export const useFileOverlayStore = create<FileOverlayState>((set, get) => ({
  target: null,
  open: (target) => {
    const current = get().target;
    if (current?.path === target.path) return;
    if (current && isPaneDirty(FILE_OVERLAY_PANE_ID)) {
      toast.error(`Save or discard your changes to ${current.label} first.`);
      return;
    }
    set({ target });
  },
  close: () => set({ target: null }),
}));
