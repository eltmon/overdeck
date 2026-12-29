// Open a path in an external editor. Every label and message names the program (PAN-7869 D-4).
import { useEffect, useState } from 'react';
import { EDITORS, WS_METHODS, type EditorEntry, type EditorId } from '@overdeck/contracts';
import { toast } from 'sonner';
import { getPreferredEditor, setPreferredEditor } from '../editorPreferences';
import { isPhonePage } from './phonePage';
import { getTransport, type PanRpcProtocolClient } from './wsTransport';

async function requestAvailableEditors(): Promise<readonly EditorId[]> {
  const result = await getTransport().request((client) =>
    (client as PanRpcProtocolClient)[WS_METHODS.getAvailableEditors](),
  );
  return (result as { editors: readonly EditorId[] }).editors;
}

let sharedAvailableEditors: Promise<readonly EditorId[]> | null = null;

/** The installed editors, asked for once. A failed request answers `[]`, and the next call asks again. */
export async function availableEditors(): Promise<readonly EditorId[]> {
  try {
    sharedAvailableEditors ??= requestAvailableEditors();
    return await sharedAvailableEditors;
  } catch {
    sharedAvailableEditors = null;
    return [];
  }
}

/**
 * The editor for an item that names it: the one the user last picked when it is installed,
 * else the first installed one. The file manager is in `EDITORS` but is not an editor.
 */
export function preferredEditorOf(available: readonly EditorId[]): EditorEntry | null {
  const editors = EDITORS.filter((entry) => entry.id !== 'file-manager' && available.includes(entry.id));
  const preferred = getPreferredEditor();
  return editors.find((entry) => entry.id === preferred) ?? editors[0] ?? null;
}

/** `preferredEditorOf` at the time it was first `needed`; null until the list is there, and on the phone. */
export function usePreferredEditor(needed = true): EditorEntry | null {
  const [editor, setEditor] = useState<EditorEntry | null>(null);
  useEffect(() => {
    if (!needed || isPhonePage()) return;
    let cancelled = false;
    void availableEditors().then((available) => {
      if (!cancelled) setEditor(preferredEditorOf(available));
    });
    return () => {
      cancelled = true;
    };
  }, [needed]);
  return editor;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Opens `path`, which may end in `:line[:column]`, in this editor. Shows a toast with the outcome. */
export function openInEditor(path: string, editor: EditorId): void {
  const label = EDITORS.find((entry) => entry.id === editor)?.label ?? editor;
  void getTransport()
    .request((client) => (client as PanRpcProtocolClient)[WS_METHODS.shellOpenInEditor]({ cwd: path, editor }))
    .then(() => {
      toast.success(`Opened in ${label}`);
    })
    .catch((error) => {
      toast.error(`Couldn't open the file in ${label}: ${reasonOf(error)}`);
    });
}

async function resolvePreferredEditor(): Promise<EditorId> {
  const available = await requestAvailableEditors();
  const preferred = getPreferredEditor();
  const editor = preferred && available.includes(preferred)
    ? preferred
    : EDITORS.find((entry) => available.includes(entry.id))?.id;
  if (!editor) throw new Error('No external editor is installed.');
  setPreferredEditor(editor);
  return editor;
}

/** `openInEditor` with the editor the user last picked, else the first one installed. */
export function openInPreferredEditor(path: string): void {
  void resolvePreferredEditor().then(
    (editor) => openInEditor(path, editor),
    (error) => {
      toast.error(`Couldn't open the file: ${reasonOf(error)}`);
    },
  );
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
