/**
 * PAN-4622: the dispatch-time check for a review request that boot adoption
 * resumed.
 *
 * Boot adoption (`verification-boot-adoption.ts`) re-enters the review door for
 * a request Overdeck already accepted, so it skips the door's dirty-tree
 * refusal: a worker that is installing dependencies at boot can leave tracked
 * files modified for a moment, and refusing there made the gates run again
 * from scratch. The check moves here, to the moment before the push. The head
 * must still be the head the pass was taken on (`dispatchOwed.head`) and the
 * tree must be clean; only the issue's own continue file, which a resume
 * appends to without committing, does not count (PAN-5925). A pass with no marker (no verified head was readable
 * when it was taken) has no head to compare, so only the tree is checked, as the door did
 * before. Last, the ticket must be known to be open (PAN-8523): the dashboard
 * may have been down while it was closed. If a check fails, nothing is pushed or
 * dispatched, the reason is journalled as `review.resume-declined`, and
 * deacon-lite's `recoverUndispatchedReviews` takes it from there, as for an
 * undispatched `verification.passed`: it re-requests the review through the
 * normal door, once the ticket is open. See docs/PIPELINE-GATES.md.
 */
import { appendPipelineEntry } from './pipeline-journal.js';
import { snapshotWorkspaceHeads } from '../git-utils.js';
import { askIssueState } from './issue-closed.js';
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { primaryShaFromAnchor, readPrimaryHead8 } from './verified-head.js';
import { readVerificationDispatchOwed } from './verification-worker-supervisor.js';

async function ticketReason(issueId: string): Promise<string | null> {
  const state = await askIssueState(issueId);
  if (state === 'open') return null;
  return state === 'closed' ? 'the ticket is closed' : 'the tracker does not say whether the ticket is open';
}

/**
 * Whether the resumed request may push and dispatch. `dirtyError` reads the
 * working tree and must fail closed: an unreadable tree is an error string,
 * never `null`.
 */
export async function confirmResumedDispatch(
  issueId: string,
  workspacePath: string,
  dirtyError: () => Promise<string | null>,
): Promise<boolean> {
  const owed = readVerificationDispatchOwed(issueId);
  const head = await snapshotWorkspaceHeads(issueId, workspacePath).catch(() => undefined);
  // Decline only on evidence: a marker whose head differs, a dirty tree, or a
  // ticket that is not known to be open.
  // PAN-5881: journal `dirtyError()`'s own message (which names the dirty or
  // unreadable member repo) rather than a fixed "uncommitted changes" string
  // that hid an unreadable-tree failure as if it were ordinary dirt.
  const reason = owed && head !== owed.head
    ? 'the head moved after verification passed'
    // PAN-8523: asked last, so a request that stays here anyway costs no question.
    : await dirtyError() ?? await ticketReason(issueId);
  if (!reason) return true;

  const canonicalIssueId = issueId.toUpperCase();
  // `data.head` is the verified head that recovery compares against.
  const verifiedHead = owed
    ? primaryShaFromAnchor(owed.head, resolveWorkspaceRepoRoots(issueId, workspacePath)[0]?.repoKey)?.slice(0, 8)
    : await readPrimaryHead8(issueId, workspacePath);
  console.warn(`[verification-adoption] ${canonicalIssueId}: review not dispatched — ${reason}`);
  appendPipelineEntry(workspacePath, {
    type: 'review.resume-declined',
    issueId: canonicalIssueId,
    source: 'verification-adoption',
    data: { reason, ...(verifiedHead ? { head: verifiedHead } : {}) },
  });
  return false;
}
