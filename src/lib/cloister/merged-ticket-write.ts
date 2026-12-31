/**
 * PAN-7541: the labels of the step after a merge in one write, for an ordinary GitHub ticket: `merged`, `verifying-on-main`,
 * the workflow labels off, and reopened when GitHub closed it with the merge. The older single steps of the step after a
 * merge reopen by the same rule, with `reopenAfterMerge` (PAN-7618).
 *
 * The rule for a failure is that of the step: only a label of `change` that cannot be set fails it. The rest is a warning.
 */
import { writeIssueState, type IssueStateWritten, type StateLabel } from '../lifecycle/issue-state-write.js';
import { MERGED_LABELS } from '../lifecycle/merged-labels.js';
import { resolveGitHubIssue, resolveTrackerType } from '../tracker-utils.js';
import { hasRegisteredMembers } from '../workspace-manager/issue-members.js';

/** False for an issue that spans projects: its transition is skipped when it ran before, and `merged` would then be missing. */
export function writesLabelsAtOnce(issueId: string): boolean {
  try {
    // Both, as the transition asks the first and the label step the second.
    return resolveTrackerType(issueId) === 'github' && resolveGitHubIssue(issueId).isGitHub && !hasRegisteredMembers(issueId);
  } catch {
    return false; // The membership record cannot be read. The closure says so.
  }
}

export interface MergedTicket { issueId: string; owner: string; repo: string; number: number }

/**
 * False when GitHub did not say how the ticket is now. Then nothing was written, `oneByOne` has set the labels of the
 * merge, and the caller writes its own. Rejects when a label of `change` could not be set.
 */
export async function writeMergedTicket(
  { issueId, owner, repo, number }: MergedTicket,
  change: { add: readonly StateLabel[]; remove: readonly string[] },
  { oneByOne, onMerged, write = writeIssueState }: { oneByOne: () => Promise<void>; onMerged: (detail: string) => void; write?: typeof writeIssueState },
): Promise<boolean> {
  const written: IssueStateWritten = await write({
    owner, repo, number, add: [MERGED_LABELS.add, ...change.add], remove: [...new Set([...MERGED_LABELS.remove, ...change.remove])], reopen: true,
  });
  if (!written.read) {
    console.warn(`[merge-agent] GitHub did not say how ${issueId} is now (${written.why}); its labels are written one by one`);
    await oneByOne();
    return false;
  }
  const fatal = change.add.flatMap(({ name }) => written.failed.get(name) ?? [])[0];
  if (fatal !== undefined) throw new Error(fatal);
  for (const [part, why] of written.failed) console.warn(`[merge-agent] ${issueId}: ${part} failed (non-fatal): ${why}`);
  if (!written.failed.has(MERGED_LABELS.add.name)) onMerged(`Applied '${MERGED_LABELS.add.name}' label on GitHub #${number}`);
  return true;
}

/** Reopens the ticket only when a merge closed it, and writes nothing else. Never rejects: it warns. */
export async function reopenAfterMerge({ issueId, owner, repo, number }: MergedTicket, write: typeof writeIssueState = writeIssueState): Promise<void> {
  const written = await write({ owner, repo, number, add: [], remove: [], reopen: true });
  const why = written.read ? written.failed.get('reopen') : written.why;
  if (why !== undefined) console.warn(`[merge-agent] ${issueId} was not reopened: ${why}`);
}
