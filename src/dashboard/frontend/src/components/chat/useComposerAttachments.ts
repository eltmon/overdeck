/**
 * PAN-6034 (WI-7, D-1): the composer's attachment input — the + button's file
 * picker, paste, drag-and-drop and removal — shared by the conversation
 * composer (`ComposerFooter`) and Home's composer.
 *
 * Pending attachments and their upload pump live in the module-level
 * `composerStore`, keyed by `storeKey`: a conversation name, or Home's draft
 * key (`home-draft:<draftId>`, see `lib/attachmentEndpoint.ts`).
 *
 * Vision gating: non-vision models can't read images, but text/PDF/code files
 * are still useful. Image files are filtered out client-side for those models
 * so the user gets a clear toast instead of a server-side silent drop.
 *
 * The React Compiler memoizes these handlers; no hand-written useCallback.
 */
import { useRef } from 'react';
import type { ChangeEvent, ClipboardEvent, DragEvent, RefObject } from 'react';
import type { LexicalEditor } from 'lexical';
import { toast } from 'sonner';
import { classifyAttachmentKind, isDotfileAttachment, isExtensionlessAttachment } from '../../lib/attachmentTypes';
import { useComposerStore, useConversationAttachments } from '../../lib/composerStore';
import { hasDragPaths, readDragPaths } from '../../lib/explorer-drag-paths';
import { findModelDef, modelSupportsImages } from '../Settings/modelCatalog';
import { insertPathsIntoComposer } from './composerPathDrop';

export interface UseComposerAttachmentsInput {
  /** The composer-store slice the attachments belong to. */
  storeKey: string;
  /** The selected model; image files are refused when it can't read images. */
  model: string;
  /** Paste is swallowed while true (a send is in flight). */
  pasteBlocked: boolean;
  /** Drop does nothing while true. */
  dropBlocked: boolean;
  /** Explorer rows dropped on the composer insert their paths at the caret. */
  editorRef: RefObject<LexicalEditor | null>;
}

export function useComposerAttachments({ storeKey, model, pasteBlocked, dropBlocked, editorRef }: UseComposerAttachmentsInput) {
  const pendingAttachments = useConversationAttachments(storeKey);
  const enqueueAttachmentsForConversation = useComposerStore((s) => s.enqueueAttachments);
  const retryAttachmentForConversation = useComposerStore((s) => s.retryAttachment);
  const removeAttachmentForConversation = useComposerStore((s) => s.removeAttachment);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const enqueueAttachments = (files: File[]) => {
    const imageFiles: File[] = [];
    const nonImageFiles: File[] = [];
    for (const file of files) {
      if (classifyAttachmentKind(file) === 'image') {
        imageFiles.push(file);
      } else {
        nonImageFiles.push(file);
      }
    }

    if (imageFiles.length > 0 && !modelSupportsImages(model)) {
      const def = findModelDef(model);
      toast.warning(
        `${def?.name ?? model} can't read images — image${imageFiles.length === 1 ? '' : 's'} not attached. ` +
        `Switch to a vision-capable model to send images.`,
      );
    }

    const filesToEnqueue = modelSupportsImages(model) ? files : nonImageFiles;
    const { rejected } = enqueueAttachmentsForConversation(storeKey, filesToEnqueue);
    if (rejected.length > 0) {
      const dotfiles = rejected.filter((file) => isDotfileAttachment(file.name));
      const extensionless = rejected.filter((file) => isExtensionlessAttachment(file.name));
      const other = rejected.filter(
        (file) => !isDotfileAttachment(file.name) && !isExtensionlessAttachment(file.name),
      );

      const joinedNames = (names: File[]) => names.map((file) => file.name).join(', ');

      if (dotfiles.length > 0) {
        toast.warning(`${joinedNames(dotfiles)} not supported (dotfile).`);
      }
      if (extensionless.length > 0) {
        toast.warning(`${joinedNames(extensionless)} not supported (extensionless file).`);
      }
      if (other.length > 0) {
        toast.warning(`${joinedNames(other)} not supported.`);
      }
    }
  };

  const handleAttachClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    if (files.length > 0) {
      enqueueAttachments(files);
    }
    // Reset the input so the same file can be selected again.
    event.target.value = '';
  };

  const removePendingAttachment = (id: string) => {
    removeAttachmentForConversation(storeKey, id);
  };

  const retryPendingAttachment = (id: string) => {
    retryAttachmentForConversation(storeKey, id);
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (pasteBlocked) {
      event.preventDefault();
      return;
    }
    const clipboardData = event.clipboardData;
    if (!clipboardData) return;

    // Harvest files from the canonical surface first:
    //  - clipboardData.files: the FileList of files in this paste
    //  - clipboardData.items (kind:'file'): per-item access; only consulted when
    //    .files is empty (some Wayland Chromium screenshot-tool pastes).
    const collected: File[] = [];
    const filesFromFiles = clipboardData.files ? Array.from(clipboardData.files) : [];
    if (filesFromFiles.length > 0) {
      collected.push(...filesFromFiles);
    } else if (clipboardData.items) {
      for (const item of Array.from(clipboardData.items)) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) collected.push(file);
        }
      }
    }

    if (collected.length > 0) {
      event.preventDefault();
      enqueueAttachments(collected);
      return;
    }

    // Nothing in the synchronous DataTransfer surfaces. Decide whether to
    // intervene further or let the paste fall through to Lexical.
    const types = Array.from(clipboardData.types ?? []);
    const hasImageType = types.some((t) => t.startsWith('image/'));
    const hasFilesType = types.includes('Files'); // Chrome legacy marker for file pastes
    const hasUriList = types.includes('text/uri-list');

    // Case A: clipboard claims to carry image bytes but DataTransfer was empty.
    // This is the Wayland Chromium screenshot-paste bug (PAN-539 regression on
    // 2026-05-25). Recovery requires the async Clipboard API, which will
    // trigger a permission prompt on first use — acceptable here because the
    // alternative is silent failure.
    if (hasImageType || hasFilesType) {
      event.preventDefault();
      if (typeof navigator !== 'undefined' && navigator.clipboard?.read) {
        void (async () => {
          try {
            const items = await navigator.clipboard.read();
            const recovered: File[] = [];
            for (const item of items) {
              for (const type of item.types) {
                if (!type.startsWith('image/')) continue;
                const blob = await item.getType(type);
                const ext = type.split('/')[1]?.split('+')[0] || 'png';
                recovered.push(new File([blob], `paste-${Date.now()}.${ext}`, { type }));
              }
            }
            if (recovered.length > 0) {
              enqueueAttachments(recovered);
            } else {
              toast.error('Couldn\'t read the pasted image. Try saving it to a file and dragging it onto the composer.');
            }
          } catch {
            toast.error('Clipboard read denied. Grant clipboard permission, or drag the image onto the composer instead.');
          }
        })();
      } else {
        toast.error('Couldn\'t read the pasted image. Try dragging the file onto the composer instead.');
      }
      return;
    }

    // Case B: file pasted from a file manager (text/uri-list). Browsers can't
    // read file:// URIs from web origins, so async-clipboard won't help here.
    // Tell the user to drag instead.
    if (hasUriList) {
      event.preventDefault();
      toast.error('Paste-from-file-manager isn\'t supported. Drag the file onto the composer instead.');
    }

    // Otherwise this is a regular text paste — pass through unchanged.
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (dropBlocked) return;
    // Explorer rows dropped here insert their paths at the caret (PAN-5190).
    const paths = readDragPaths(event.dataTransfer);
    if (paths) {
      if (editorRef.current) insertPathsIntoComposer(editorRef.current, paths);
      return;
    }
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    enqueueAttachments(files);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (hasDragPaths(Array.from(event.dataTransfer.types))) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      return;
    }
    const items = Array.from(event.dataTransfer.items);
    // Accept any file-kind drag (files don't expose their MIME type during dragover —
    // type is empty until drop on most browsers).
    if (items.some((item) => item.kind === 'file')) {
      event.preventDefault();
    }
  };

  return {
    pendingAttachments,
    fileInputRef,
    enqueueAttachments,
    handleAttachClick,
    handleFileInputChange,
    removePendingAttachment,
    retryPendingAttachment,
    handlePaste,
    handleDrop,
    handleDragOver,
  };
}
