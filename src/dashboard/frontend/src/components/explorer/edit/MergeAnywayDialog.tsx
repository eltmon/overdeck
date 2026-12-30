/**
 * Asks before the PR of an edit workspace merges (PAN-8025). With `unchecked`
 * it says that GitHub allows the merge while the PR's checks have not all
 * passed (mergeStateStatus UNSTABLE, PAN-5391). Built on shared/Modal like the other
 * edit-workspace dialogs.
 */
import { Modal } from '../../shared/Modal'
import styles from './editDialog.module.css'

export interface MergeAnywayDialogProps {
  prNumber: number
  defaultBranch: string
  unchecked: boolean
  onCancel(): void
  onConfirm(): void
}

export function MergeAnywayDialog({ prNumber, defaultBranch, unchecked, onCancel, onConfirm }: MergeAnywayDialogProps) {
  return (
    <Modal
      title={unchecked ? `Merge PR #${prNumber} before its checks pass?` : `Merge PR #${prNumber} to ${defaultBranch}?`}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className={styles.button} onClick={onCancel}>Cancel</button>
          <button type="button" className={styles.primaryButton} onClick={onConfirm}>{unchecked ? 'Merge anyway' : 'Merge'}</button>
        </>
      }
    >
      <div className={styles.form} data-testid="merge-anyway-dialog">
        <p className={styles.text}>
          {unchecked
            ? <>GitHub allows this merge, but the PR's checks have not all passed. Merging now squashes it into{' '}
              <code>{defaultBranch}</code> without waiting for them.</>
            : <>The PR's checks passed. Merging squashes it into <code>{defaultBranch}</code> and removes this edit workspace.</>}
        </p>
      </div>
    </Modal>
  )
}
