// Open a path in the external editor the user last picked, else the first one installed.
import { EDITORS, WS_METHODS, type EditorId } from '@overdeck/contracts';
import { toast } from 'sonner';
import { getPreferredEditor, setPreferredEditor } from '../editorPreferences';
import { getTransport, type PanRpcProtocolClient } from './wsTransport';

async function resolvePreferredEditor(): Promise<EditorId> {
  const result = await getTransport().request((client) =>
    (client as PanRpcProtocolClient)[WS_METHODS.getAvailableEditors](),
  );
  const availableEditors = (result as { editors: readonly EditorId[] }).editors;
  const preferred = getPreferredEditor();
  const editor = preferred && availableEditors.includes(preferred)
    ? preferred
    : EDITORS.find((entry) => availableEditors.includes(entry.id))?.id;
  if (!editor) throw new Error('No available editors found.');
  setPreferredEditor(editor);
  return editor;
}

/** `path` may end in `:line[:column]`. Shows a toast with the outcome. */
export function openInPreferredEditor(path: string): void {
  void resolvePreferredEditor()
    .then((editor) => getTransport().request((client) =>
      (client as PanRpcProtocolClient)[WS_METHODS.shellOpenInEditor]({
        cwd: path,
        editor,
      }),
    ))
    .then(() => {
      toast.success('Opened in editor');
    })
    .catch((error) => {
      toast.error(`Failed to open file: ${error instanceof Error ? error.message : String(error)}`);
    });
}

/** Opens the folder that holds the file, with the file selected. `path` has no `:line` at its end. */
export function revealInFileManager(path: string): void {
  void getTransport()
    .request((client) => (client as PanRpcProtocolClient)[WS_METHODS.shellOpenInEditor]({
      cwd: path,
      editor: 'file-manager',
      reveal: true,
    }))
    .catch((error) => {
      toast.error(`Failed to open containing folder: ${error instanceof Error ? error.message : String(error)}`);
    });
}
