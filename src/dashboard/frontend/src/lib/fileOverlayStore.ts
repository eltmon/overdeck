// The file open over the page (PAN-7869), where no Stage pane is beside the
// conversation: a popout window, an issue drawer, the phone page.
import { toast } from 'sonner';
import { create } from 'zustand';
import { isPaneDirty } from '../components/Stage/paneWindows/dirtyPanes';
import { isPhonePage } from './phonePage';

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
  /**
   * Marks the history entry of the open file on the phone, where Back closes the file and stays in
   * the conversation. Null elsewhere. An entry left over from before a reload has another token.
   */
  historyToken: number | null;
  /** Refused, with a message, while another file has unsaved text. */
  open(target: FileOverlayTarget): void;
  /** Closes without a question; `FileOverlayHost` asks first when there is unsaved text. */
  close(): void;
  /** Puts the file's entry back after Back left it. */
  holdHistoryEntry(): void;
}

/** Whether the current history entry is the one of the open file. */
export function ownsHistoryEntry(token: number): boolean {
  return (window.history.state as { fileOverlay?: number } | null)?.fileOverlay === token;
}

export const useFileOverlayStore = create<FileOverlayState>((set, get) => ({
  target: null,
  historyToken: null,
  open: (target) => {
    const current = get().target;
    if (current?.path === target.path) return;
    if (current && isPaneDirty(FILE_OVERLAY_PANE_ID)) {
      toast.error(`Save or discard your changes to ${current.label} first.`);
      return;
    }
    set({ target });
    // Here and not in an effect: StrictMode runs effects twice and would add two entries.
    if (!current && isPhonePage()) {
      set({ historyToken: Date.now() });
      get().holdHistoryEntry();
    }
  },
  close: () => {
    const { historyToken } = get();
    set({ target: null, historyToken: null });
    if (historyToken !== null && ownsHistoryEntry(historyToken)) window.history.back();
  },
  holdHistoryEntry: () => {
    window.history.pushState({ ...window.history.state, fileOverlay: get().historyToken }, '');
  },
}));
