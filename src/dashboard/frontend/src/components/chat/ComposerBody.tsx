/**
 * PAN-7493 (FR-7): the composer card that every full message box shares: the
 * attachment strip, the upload notice, the prompt editor, the toolbar slot, the
 * file input and the voice panel. The conversation (`ComposerFooter`), the start
 * page (`HomeComposer`), the project page box and the New conversation dialog
 * render it; each keeps its own toolbar and send logic.
 */
import type { HTMLAttributes, ReactNode } from 'react';
import { getAttachmentAccept, type PendingAttachment } from '../../lib/composerStore';
import { ComposerAttachmentStrip } from './ComposerAttachmentStrip';
import { ComposerPromptEditor, type ComposerPromptEditorProps } from './ComposerPromptEditor';
import { ComposerUploadNotice } from './ComposerUploadNotice';
import { openImageLightbox } from './ImageLightbox';
import { cancelUploadWait } from './uploadsBeforeSend';
import type { ComposerBodyState } from './useComposerBody';
import { VoiceWidget } from './VoiceWidget';
import type { Conversation } from '../CommandDeck/ConversationList';

export interface ComposerBodyProps {
  body: ComposerBodyState;
  editor: Omit<ComposerPromptEditorProps, 'onPaste'>;
  toolbar: ReactNode;
  /** Before the attachment strip. */
  above?: ReactNode;
  /** Between the upload notice and the editor. */
  notice?: ReactNode;
  /** After the voice panel. */
  below?: ReactNode;
  /** Something is left to send once the failed attachments are gone. */
  canSendWithout: boolean;
  /** Called after the failed attachments are removed. */
  onSendWithout: () => void;
  /** Default: the shared picture viewer. */
  onOpenImage?: (attachment: PendingAttachment) => void;
  voice: {
    onSendDirect: (text: string) => void;
    conversation?: Pick<Conversation, 'name'>;
    autoStartToken?: number;
  };
  className: string;
  testId?: string;
  attachInputTestId: string;
  /** Wraps the editor in one div with these attributes; absent = no extra element. */
  editorFrame?: HTMLAttributes<HTMLDivElement>;
}

function openAttachmentImage(attachment: PendingAttachment): void {
  openImageLightbox(attachment.previewUrl!, attachment.file.name);
}

export function ComposerBody({
  body,
  editor,
  toolbar,
  above,
  notice,
  below,
  canSendWithout,
  onSendWithout,
  onOpenImage = openAttachmentImage,
  voice,
  className,
  testId,
  attachInputTestId,
  editorFrame,
}: ComposerBodyProps) {
  const {
    storeKey,
    waiting,
    pendingAttachments,
    fileInputRef,
    handleFileInputChange,
    removePendingAttachment,
    retryPendingAttachment,
    handlePaste,
    handleDrop,
    handleDragOver,
    voiceOpen,
    setVoiceState,
    insertVoiceText,
  } = body;
  const promptEditor = <ComposerPromptEditor {...editor} onPaste={handlePaste} />;

  return (
    <div className={className} data-testid={testId} onDrop={handleDrop} onDragOver={handleDragOver}>
      {above}
      <ComposerAttachmentStrip
        attachments={pendingAttachments}
        onOpenImage={onOpenImage}
        onRemove={removePendingAttachment}
        onRetry={retryPendingAttachment}
      />
      <ComposerUploadNotice
        attachments={pendingAttachments}
        waiting={waiting}
        canSendWithout={canSendWithout}
        onCancelWait={() => cancelUploadWait(storeKey)}
        onSendWithout={() => {
          for (const attachment of pendingAttachments) if (attachment.error) removePendingAttachment(attachment.id);
          onSendWithout();
        }}
      />
      {notice}
      {editorFrame ? <div {...editorFrame}>{promptEditor}</div> : promptEditor}
      {toolbar}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={getAttachmentAccept()}
        onChange={handleFileInputChange}
        style={{ display: 'none' }}
        aria-hidden="true"
        tabIndex={-1}
        data-testid={attachInputTestId}
      />
      {voiceOpen && (
        <VoiceWidget
          conversation={voice.conversation}
          onInsert={insertVoiceText}
          onSendDirect={voice.onSendDirect}
          onStateChange={setVoiceState}
          autoStartToken={voice.autoStartToken}
        />
      )}
      {below}
    </div>
  );
}
