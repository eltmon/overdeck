/**
 * A file over the page (PAN-7869): the Stage's EditorPane in a dialog, for a
 * conversation with no pane beside it. It renders outside every
 * StageDeckProvider, so a file link in the Preview opens here too.
 */
import { FILE_OVERLAY_PANE_ID, type FileOverlayTarget } from '../../lib/fileOverlayStore';
import type { WorkspacePane } from '../../lib/panesStore';
import { Modal } from '../shared/Modal';
import { EditorPane } from '../Stage/panes/EditorPane';
import type { StageContext } from '../Stage/types';
import { FileOpenProblem } from './FileOpenProblem';

// EditorPane opens no panes; there is no deck here to open them in.
const NO_DECK: StageContext = { workspaceId: FILE_OVERLAY_PANE_ID, openPane: () => {} };

interface FileOverlayProps {
  target: FileOverlayTarget;
  /** Asks first when there is unsaved text. */
  onClose: () => void;
}

export default function FileOverlay({ target, onClose }: FileOverlayProps) {
  const { path, label, citeConversationName, problem } = target;

  const pane: WorkspacePane = {
    paneId: FILE_OVERLAY_PANE_ID,
    paneType: 'editor',
    label,
    createdAt: 0,
    editorFilePath: path,
    ...(citeConversationName ? { citeConversationName } : {}),
  };

  return (
    <Modal title={label} description={problem ? undefined : path} size="xl" onClose={onClose}>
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
