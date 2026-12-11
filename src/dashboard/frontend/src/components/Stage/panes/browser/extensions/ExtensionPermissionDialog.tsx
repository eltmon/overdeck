/**
 * The permission prompt (PAN-6048 §5.13b, §6): `"<name>" wants more access`, the warnings and the
 * host access, then `Allow` / `Deny`. The answer is `extensionPromptAnswer`; the first answer from
 * any tab of the partition wins, and the host closes the prompt everywhere else.
 */
import { Modal } from '../../../../shared/Modal'
import formStyles from '../../../../shared/ModalForm.module.css'
import type { BrowserExtensionPrompt } from '../browserChromeContext'

export interface ExtensionPermissionDialogProps {
  readonly prompt: BrowserExtensionPrompt
  readonly onAnswer: (allow: boolean) => void
}

export function ExtensionPermissionDialog({ prompt, onAnswer }: ExtensionPermissionDialogProps) {
  return (
    <Modal
      title={`"${prompt.name}" wants more access`}
      size="narrow"
      onClose={() => onAnswer(false)}
      footer={
        <>
          <button type="button" onClick={() => onAnswer(false)} className={formStyles.button}>
            Deny
          </button>
          <button type="button" onClick={() => onAnswer(true)} className={formStyles.primaryButton}>
            Allow
          </button>
        </>
      }
    >
      <ul className="list-disc pl-5 space-y-1 text-sm text-foreground">
        {prompt.warnings.map((warning) => (
          <li key={warning}>{warning}</li>
        ))}
      </ul>
      {prompt.hostAccess.length > 0 ? <p className="mt-2 text-sm text-foreground">Site access: {prompt.hostAccess.join(', ')}</p> : null}
    </Modal>
  )
}
