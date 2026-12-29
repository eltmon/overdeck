/**
 * The one message for a file Overdeck could not open (PAN-7869 D-8): the editor
 * pane, the file over the page and pictures all show it. It says why and shows
 * the path first; an external program starts only from its named button.
 */
import { toast } from 'sonner';
import { openInEditor, usePreferredEditor } from '../../lib/openInEditor';
import formStyles from '../shared/ModalForm.module.css';

interface FileOpenProblemProps {
  path: string;
  message: string;
  /** The server's error code. */
  code?: string;
}

export function FileOpenProblem({ path, message, code }: FileOpenProblemProps) {
  const editor = usePreferredEditor();

  const copyPath = async () => {
    try {
      // Undefined on plain http, so this throws there.
      await navigator.clipboard.writeText(path);
      toast.success('Copied path');
    } catch {
      toast.error("Your browser doesn't let this page copy. Select the path and copy it yourself.");
    }
  };

  return (
    <div role="alert" className="flex flex-col gap-3 text-sm text-foreground">
      <p className="font-medium">Couldn’t open this file</p>
      <p className="text-muted-foreground">{message}</p>
      <p className="select-text break-all font-mono text-xs">{path}</p>
      <div className="flex flex-wrap gap-2">
        {editor && code !== 'FILE_NOT_FOUND' && (
          <button type="button" className={formStyles.button} onClick={() => openInEditor(path, editor.id)}>
            Open in {editor.label}
          </button>
        )}
        <button type="button" className={formStyles.button} onClick={() => void copyPath()}>
          Copy path
        </button>
      </div>
    </div>
  );
}
