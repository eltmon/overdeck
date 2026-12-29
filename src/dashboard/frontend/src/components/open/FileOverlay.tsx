/**
 * A file over the page (PAN-7869): the Stage's EditorPane in a dialog, for a
 * conversation with no pane beside it. It renders outside every
 * StageDeckProvider, so a file link in the Preview opens here too.
 */
import { useEffect } from 'react';
import { FILE_OVERLAY_PANE_ID, type FileOverlayTarget } from '../../lib/fileOverlayStore';
import type { WorkspacePane } from '../../lib/panesStore';
import { useConfirm } from '../DialogProvider';
import { Modal } from '../shared/Modal';
import { isPaneDirty } from '../Stage/paneWindows/dirtyPanes';
import { EditorPane } from '../Stage/panes/EditorPane';
import type { StageContext } from '../Stage/types';
import { FileOpenProblem } from './FileOpenProblem';

// EditorPane opens no panes; there is no deck here to open them in.
const NO_DECK: StageContext = { workspaceId: FILE_OVERLAY_PANE_ID, openPane: () => {} };

interface FileOverlayProps {
  target: FileOverlayTarget;
  onClose: () => void;
}

export default function FileOverlay({ target, onClose }: FileOverlayProps) {
  const { path, label, citeConversationName, problem } = target;
  const confirm = useConfirm();

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (isPaneDirty(FILE_OVERLAY_PANE_ID)) event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  const close = async () => {
    if (isPaneDirty(FILE_OVERLAY_PANE_ID)) {
      const discard = await confirm({
        title: 'Discard your changes?',
        message: `Your changes to ${label} are not saved.`,
        confirmLabel: 'Discard',
        variant: 'destructive',
      });
      if (!discard) return;
    }
    onClose();
  };

  const pane: WorkspacePane = {
    paneId: FILE_OVERLAY_PANE_ID,
    paneType: 'editor',
    label,
    createdAt: 0,
    editorFilePath: path,
    ...(citeConversationName ? { citeConversationName } : {}),
  };

  return (
    <Modal title={label} description={problem ? undefined : path} size="xl" onClose={() => void close()}>
      {problem ? (
        <div className="py-4">
          <FileOpenProblem path={path} message={problem.message} code={problem.code} />
        </div>
      ) : (
        // The pane fills its parent, so the parent needs a height. The key gives another file its
        // own editor and keeps the dialog, which gives focus back to the link that opened it.
        <div className="h-[calc(100dvh-12rem)]">
          <EditorPane key={path} pane={pane} ctx={NO_DECK} />
        </div>
      )}
    </Modal>
  );
}
