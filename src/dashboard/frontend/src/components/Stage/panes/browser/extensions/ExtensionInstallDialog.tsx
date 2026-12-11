/**
 * The pane's install dialog (PAN-6048 §5.13, §6): given a Web Store extension id (from the store
 * bar's `Add to Overdeck` or the store's own intercepted install click), it reads the preview
 * (`POST /api/browser/extensions/preview`) and shows the shared install prompt, which installs
 * through `POST /api/browser/extensions`. No stream input is needed.
 */
import { useEffect } from 'react'

import { Modal } from '../../../../shared/Modal'
import formStyles from '../../../../shared/ModalForm.module.css'
import { ExtensionInstallConfirm } from '../../../../Settings/browser/ExtensionDialogs'
import { usePreviewExtension } from '../../../../Settings/browser/extensionsApi'

export interface ExtensionInstallDialogProps {
  readonly extensionId: string
  /** The tab's profile: the prompt's default `Turn on in profile`. */
  readonly profileId: string
  readonly onClose: () => void
}

export function ExtensionInstallDialog({ extensionId, profileId, onClose }: ExtensionInstallDialogProps) {
  const preview = usePreviewExtension()
  const { mutate } = preview
  useEffect(() => {
    mutate({ webstore: extensionId })
  }, [mutate, extensionId])
  if (preview.data) return <ExtensionInstallConfirm preview={preview.data} profileId={profileId} onClose={onClose} />
  return (
    <Modal
      title="Add extension"
      size="narrow"
      onClose={onClose}
      footer={
        <button type="button" onClick={onClose} className={formStyles.button}>
          Cancel
        </button>
      }
    >
      {preview.error ? (
        <p role="alert" className="text-xs text-destructive">
          {preview.error.message}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">Reading the extension from the Chrome Web Store…</p>
      )}
    </Modal>
  )
}
