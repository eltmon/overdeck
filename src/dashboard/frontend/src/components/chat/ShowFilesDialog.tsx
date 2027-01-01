/**
 * PAN-8318: "Show the files" of a thing. The menu item opens a dialog with the list; where a file manager
 * can open on the person's screen, the same click opens the folder. One host at the app root, so the dialog
 * outlives the menu. The click does the work, never an effect: React runs an effect twice in development.
 * The page sends the conversation's name and no path.
 */
import { create } from 'zustand';
import { FolderOpen, Loader2 } from 'lucide-react';
import { thingOf, type ThingFiles as Answer } from '@overdeck/contracts';
import { isPhonePage } from '../../lib/phonePage';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { MenuItemButton } from '../shared/ContextMenu';
import { Modal } from '../shared/Modal';
import formStyles from '../shared/ModalForm.module.css';
import { ThingFiles } from './ThingFiles';

interface ShowFilesState {
  /** The conversation the dialog is about; null: closed. */
  name: string | null;
  list: Answer | null;
  readFailed: boolean;
  openFailed: boolean;
  /** Counts the clicks, so a late answer never lands in another dialog. */
  run: number;
  show: (name: string) => Promise<void>;
  openFolder: () => Promise<void>;
  close: () => void;
}

const filesUrl = (name: string) => `/api/conversations/${encodeURIComponent(name)}/files`;

/** A click would open the folder: it is there, the server can, and this is not the phone page. */
const clickOpens = (list: Answer) => list.state === 'there' && list.opens && !isPhonePage();

export const useShowFilesStore = create<ShowFilesState>((set, get) => ({
  name: null,
  list: null,
  readFailed: false,
  openFailed: false,
  run: 0,
  show: async (name) => {
    const run = get().run + 1;
    set({ name, run, list: null, readFailed: false, openFailed: false });
    let list: Answer;
    try {
      const response = await fetch(filesUrl(name));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      list = await response.json() as Answer;
    } catch {
      if (get().run === run) set({ readFailed: true });
      return;
    }
    if (get().run !== run) return;
    set({ list });
    if (clickOpens(list)) await get().openFolder();
  },
  openFolder: async () => {
    const { name, run } = get();
    if (!name) return;
    set({ openFailed: false });
    const opened = await dashboardMutationJsonHeaders()
      .then((headers) => fetch(`${filesUrl(name)}/open`, { method: 'POST', headers }))
      .then((response) => response.ok, () => false);
    if (!opened && get().run === run) set({ openFailed: true });
  },
  close: () => set((state) => ({ name: null, run: state.run + 1 })),
}));

interface MenuConversation {
  name: string;
  cwd?: string | null;
  projectKey?: string | null;
  origin?: string;
}

/** Only for a thing of this computer: a linked or vault conversation has its files somewhere else. */
export function ShowFilesMenuItem({ conversation, onDone }: { conversation: MenuConversation; onDone: () => void }) {
  if (conversation.origin === 'vault' || conversation.origin === 'linked' || !thingOf(conversation)) return null;
  return (
    <MenuItemButton
      data-testid="conversation-menu-show-files"
      onClick={() => {
        void useShowFilesStore.getState().show(conversation.name);
        onDone();
      }}
    >
      <FolderOpen size={14} />
      Show the files
    </MenuItemButton>
  );
}

export function ShowFilesDialogHost() {
  const { name, list, readFailed, openFailed, show, openFolder, close } = useShowFilesStore();
  if (!name) return null;
  const footer = readFailed ? (
    <button type="button" className={formStyles.primaryButton} onClick={() => void show(name)}>Try again</button>
  ) : list && clickOpens(list) ? (
    <button type="button" className={formStyles.primaryButton} onClick={() => void openFolder()}>Open the folder</button>
  ) : null;
  return (
    <Modal title="Show the files" size="narrow" onClose={close} footer={footer}>
      <div className={formStyles.content}>
        {list && <ThingFiles list={list} />}
        {readFailed && <p role="alert" className="text-[13px]">Overdeck could not read the files. Try again.</p>}
        {openFailed && <p role="alert" className="mt-3 text-[13px]">The folder did not open. It is in your home folder.</p>}
        {!list && !readFailed && (
          <div role="status" aria-label="Loading" className="flex justify-center py-4">
            <Loader2 size={16} aria-hidden className="animate-spin text-muted-foreground" />
          </div>
        )}
      </div>
    </Modal>
  );
}
