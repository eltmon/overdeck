/** PAN-8025: closing several issues always asks first, and says which ones are skipped because an agent runs. */
import type { Issue } from '../types';
import { Modal } from './shared/Modal';
import formStyles from './shared/ModalForm.module.css';

interface BulkCloseOutDialogProps {
  issues: Issue[];
  /** The selected issues with a running agent. They stay open. */
  skipped: Issue[];
  onClose: () => void;
  onConfirm: () => void;
}

const countIssues = (count: number) => (count === 1 ? '1 issue' : `${count} issues`);

export function BulkCloseOutDialog({ issues, skipped, onClose, onConfirm }: BulkCloseOutDialogProps) {
  const skippedIds = new Set(skipped.map((issue) => issue.identifier));
  const closing = issues.filter((issue) => !skippedIds.has(issue.identifier)).length;
  return (
    <Modal
      title={closing > 0 ? `Close ${countIssues(closing)}?` : 'None of these issues can close now'}
      size="narrow"
      onClose={onClose}
      footer={<>
        <button type="button" onClick={onClose} className={formStyles.button}>
          Cancel
        </button>
        <button type="button" onClick={onConfirm} disabled={closing === 0} className={formStyles.primaryButton}>
          Close {countIssues(closing)}
        </button>
      </>}
    >
      <div className={`${formStyles.content} space-y-4`}>
        <ul className="space-y-2 max-h-48 overflow-y-auto">
          {issues.map((issue) => (
            <li key={issue.identifier} className="flex items-baseline gap-2 rounded-lg border border-border/70 bg-card px-3 py-2">
              <span className="shrink-0 text-sm font-medium text-foreground">{issue.identifier}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={issue.title}>{issue.title}</span>
              {skippedIds.has(issue.identifier) && (
                <span className="shrink-0 text-xs text-state-needs-you">has a running agent, will be skipped</span>
              )}
            </li>
          ))}
        </ul>
        {closing > 0 && (
          <p className={formStyles.hint}>
            This archives their work, cleans up their workspaces and closes them in the tracker.
          </p>
        )}
      </div>
    </Modal>
  );
}
