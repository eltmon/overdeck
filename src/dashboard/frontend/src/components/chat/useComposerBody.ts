/**
 * PAN-7493 (D-1): the state behind `ComposerBody`: the attachments of one
 * composer-store slice, the wait for their uploads, and the voice panel. The
 * caller decides what else blocks a paste or a drop, and owns the text.
 *
 * The React Compiler memoizes these handlers; no hand-written useCallback.
 */
import { useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { $createParagraphNode, $createTextNode, $getRoot, type LexicalEditor } from 'lexical';
import { useWaitingForUploads } from '../../lib/composerStore';
import { useComposerAttachments } from './useComposerAttachments';

export interface ComposerVoiceState {
  isListening: boolean;
  error: string | null;
}

export interface UseComposerBodyInput {
  /** The composer-store slice: a conversation name or a `home-draft:<draftId>` key. */
  storeKey: string;
  /** The selected model; image files are refused when it can't read images. */
  model: string;
  /** Besides the wait for uploads, which always blocks both. */
  pasteBlocked: boolean;
  dropBlocked: boolean;
  editorRef: RefObject<LexicalEditor | null>;
  setText: Dispatch<SetStateAction<string>>;
}

export function useComposerBody({ storeKey, model, pasteBlocked, dropBlocked, editorRef, setText }: UseComposerBodyInput) {
  // PAN-7160: Send was pressed and waits for uploads; the text stays in the box, locked.
  const waiting = useWaitingForUploads(storeKey);
  const attachments = useComposerAttachments({
    storeKey,
    model,
    pasteBlocked: pasteBlocked || waiting,
    dropBlocked: dropBlocked || waiting,
    editorRef,
  });
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [voiceState, setVoiceState] = useState<ComposerVoiceState>({ isListening: false, error: null });

  const insertVoiceText = (voiceText: string) => {
    const trimmed = voiceText.trim();
    if (!trimmed) return;
    const editor = editorRef.current;
    if (!editor) return;
    editor.update(() => {
      const root = $getRoot();
      const existing = root.getTextContent().trim();
      root.clear();
      const paragraph = $createParagraphNode();
      paragraph.append($createTextNode([existing, trimmed].filter(Boolean).join(existing ? '\n' : '')));
      root.append(paragraph);
    });
    setText((existing) => [existing.trim(), trimmed].filter(Boolean).join(existing.trim() ? '\n' : ''));
    editor.focus();
  };

  return { ...attachments, storeKey, waiting, voiceOpen, setVoiceOpen, voiceState, setVoiceState, insertVoiceText };
}

export type ComposerBodyState = ReturnType<typeof useComposerBody>;
