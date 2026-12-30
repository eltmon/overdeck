import { githubIssueWriteRefusal } from '../tracker/github-issue-write.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { runGh } from '../github-quota/run-gh.js';
import { PARKED_LABEL, VETOED_LABEL, BLOCKS_MAIN_LABEL, READY_LABEL, RELEASED_LABEL, OBJECTION_LABEL } from './pickup.js';

export { PARKED_LABEL, VETOED_LABEL, BLOCKS_MAIN_LABEL, READY_LABEL, RELEASED_LABEL, OBJECTION_LABEL };

/**
 * Add or remove a GitHub label on an issue. Non-GitHub issues are silently
 * skipped; the ignored failure keeps a missing-label / already-applied no-op non-fatal.
 */
async function editIssueLabel(issueId: string, op: 'add' | 'remove', label: string): Promise<void> {
  const resolution = resolveGitHubIssue(issueId);
  if (!resolution.isGitHub || await githubIssueWriteRefusal(issueId)) return;
  const { owner, repo, number } = resolution;
  const flag = op === 'add' ? '--add-label' : '--remove-label';
  try {
    await runGh(['issue', 'edit', String(number), '--repo', `${owner}/${repo}`, flag, label], { caller: 'lifecycle', timeout: 0 });
  } catch {
    // Ignored: the shell form this replaced ended in `|| true`.
  }
}

/**
 * Removes the `parked` label, or says why the issue still has it (PAN-7962). `labels` are the ones the
 * issue has now: a tracker that Overdeck may not write to is no obstacle when the label is not there.
 */
export async function removeParkedLabelOrSay(issueId: string, labels: readonly string[]): Promise<string | null> {
  const isLabelled = labels.some((label) => label.toLowerCase() === PARKED_LABEL);
  const resolution = resolveGitHubIssue(issueId);
  if (!resolution.isGitHub) return isLabelled ? `Overdeck cannot change labels in its tracker. Remove the label "${PARKED_LABEL}" there.` : null;
  const refusal = await githubIssueWriteRefusal(issueId);
  if (refusal) return isLabelled ? refusal : null;
  const { owner, repo, number } = resolution;
  try {
    await runGh(['issue', 'edit', String(number), '--repo', `${owner}/${repo}`, '--remove-label', PARKED_LABEL], { caller: 'lifecycle', timeout: 0 });
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The repository has no such label, so the issue has none either.
    return message.includes(`'${PARKED_LABEL}' not found`) ? null : `the label "${PARKED_LABEL}" could not be removed: ${message.split('\n')[0]}`;
  }
}

const addIssueLabel = (issueId: string, label: string): Promise<void> => editIssueLabel(issueId, 'add', label);
const removeIssueLabel = (issueId: string, label: string): Promise<void> => editIssueLabel(issueId, 'remove', label);

// PAN-2006 pipeline-state labels.
export const applyIssueParkedLabel = (id: string): Promise<void> => addIssueLabel(id, PARKED_LABEL);
export const applyIssueVetoedLabel = (id: string): Promise<void> => addIssueLabel(id, VETOED_LABEL);
export const removeIssueVetoedLabel = (id: string): Promise<void> => removeIssueLabel(id, VETOED_LABEL);
export const applyIssueBlocksMainLabel = (id: string): Promise<void> => addIssueLabel(id, BLOCKS_MAIN_LABEL);
export const removeIssueBlocksMainLabel = (id: string): Promise<void> => removeIssueLabel(id, BLOCKS_MAIN_LABEL);
export const applyIssueReadyLabel = (id: string): Promise<void> => addIssueLabel(id, READY_LABEL);
export const removeIssueReadyLabel = (id: string): Promise<void> => removeIssueLabel(id, READY_LABEL);

// PAN-2059 pickup-gate labels.
export const applyIssueReleasedLabel = (id: string): Promise<void> => addIssueLabel(id, RELEASED_LABEL);
export const removeIssueReleasedLabel = (id: string): Promise<void> => removeIssueLabel(id, RELEASED_LABEL);
export const applyIssueObjectionLabel = (id: string): Promise<void> => addIssueLabel(id, OBJECTION_LABEL);
export const removeIssueObjectionLabel = (id: string): Promise<void> => removeIssueLabel(id, OBJECTION_LABEL);
