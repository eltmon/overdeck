import { lazy, Suspense, useEffect } from 'react';
import { FILE_OVERLAY_PANE_ID, ownsHistoryEntry, useFileOverlayStore } from '../../lib/fileOverlayStore';
import { useConfirm } from '../DialogProvider';
import { isPaneDirty } from '../Stage/paneWindows/dirtyPanes';

const FileOverlay = lazy(() => import('./FileOverlay'));

/**
 * Mounted beside the app, so the conversation under the file stays mounted in every window.
 * It asks before unsaved text is lost: on close, on Back (the phone) and when the window closes.
 */
export function FileOverlayHost() {
  const target = useFileOverlayStore((s) => s.target);
  const confirm = useConfirm();
  const isOpen = target !== null;

  const requestClose = async () => {
    const { target: current, close } = useFileOverlayStore.getState();
    if (current && isPaneDirty(FILE_OVERLAY_PANE_ID)) {
      const discard = await confirm({
        title: 'Discard your changes?',
        message: `Your changes to ${current.label} are not saved.`,
        confirmLabel: 'Discard',
        variant: 'destructive',
      });
      if (!discard) return;
    }
    close();
  };

  useEffect(() => {
    if (!isOpen) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (isPaneDirty(FILE_OVERLAY_PANE_ID)) event.preventDefault();
    };
    const onPopState = () => {
      const { historyToken, holdHistoryEntry } = useFileOverlayStore.getState();
      if (historyToken === null || ownsHistoryEntry(historyToken)) return;
      // Back left the file's entry. With unsaved text, go back onto it until the question is answered.
      if (isPaneDirty(FILE_OVERLAY_PANE_ID)) holdHistoryEntry();
      void requestClose();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('popstate', onPopState);
    };
  }, [isOpen, requestClose]);

  if (!target) return null;
  return (
    <Suspense fallback={null}>
      <FileOverlay target={target} onClose={() => void requestClose()} />
    </Suspense>
  );
}
