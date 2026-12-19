// The dialog a portable code link (PAN-6657) shows when this machine has no
// checkout of its repository: clone it and add it as a project (then open the
// link again), or open the file on its forge. Nothing is cloned or opened
// without the viewer's click.

import { codeLinkCloneUrl, codeLinkHostLabel, codeLinkWebUrl, type CodeLinkParams } from '@overdeck/contracts'
import { buttonClass } from '../project/new/ProjectCreateForm'
import { useAddProjectDialog } from '../project/new/addProjectDialogStore'
import { Modal } from '../shared/Modal'

export interface MissingRepoDialogProps {
  link: CodeLinkParams
  onClose: () => void
  /** Called after the cloned project is created, to open the link again. */
  onCloned: () => void
}

export function MissingRepoDialog({ link, onClose, onCloned }: MissingRepoDialogProps) {
  const host = codeLinkHostLabel(link.repo)
  return (
    <Modal
      title="Open this repository?"
      onClose={onClose}
      footer={
        <>
          <button type="button" className={buttonClass} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={buttonClass}
            onClick={() => {
              onClose()
              window.open(codeLinkWebUrl(link), '_blank', 'noopener,noreferrer')
            }}
          >
            Open on {host}
          </button>
          <button
            type="button"
            className={buttonClass}
            onClick={() => {
              onClose()
              useAddProjectDialog.getState().show('clone', undefined, {
                initialUrl: codeLinkCloneUrl(link.repo),
                onCreated: () => onCloned(),
              })
            }}
          >
            Clone and add as a project
          </button>
        </>
      }
    >
      <p className="text-sm text-foreground">
        <span className="font-mono">{link.repo}</span> isn&apos;t a project on this machine. Clone it and add it as a
        project, or open the file on {host}.
      </p>
    </Modal>
  )
}
