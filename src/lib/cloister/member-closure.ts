/**
 * Closure of an issue that spans registered projects (PAN-6944).
 *
 * The post-merge tracker transition runs once per issue. `postMergeLifecycle`
 * already joins concurrent runs inside one process; for a spanning issue this
 * module also serializes the transition across processes under a per-issue
 * lock beside the membership record, and reads the tracker again first. The
 * tracker's open state is the completion marker: an issue the tracker already
 * closed is not transitioned again, so a retry after a timeout never repeats
 * a transition that succeeded. Ordinary issues run the transition unchanged.
 */
import { mkdir } from 'node:fs/promises';
import { withFileLock } from '../vault/file-lock.js';
import { hasRegisteredMembers, issueMembersDir, issueMembersPath } from '../workspace-manager/issue-members.js';

export type ReadTrackerOpen = (issueId: string) => Promise<{ readonly open: boolean } | null>;

async function defaultReadTrackerOpen(issueId: string): Promise<{ readonly open: boolean } | null> {
  const { readIssueFromTracker } = await import('../overdeck/derived-issue-state.js');
  return readIssueFromTracker(issueId);
}

/**
 * Run `transition` for `issueId`. For a spanning issue it runs under the
 * issue's closure lock and only while the tracker still reports the issue
 * open; it returns false when it skipped the transition.
 */
export async function runSpanningClosure(
  issueId: string,
  transition: () => Promise<void>,
  readTrackerOpen: ReadTrackerOpen = defaultReadTrackerOpen,
): Promise<boolean> {
  if (!hasRegisteredMembers(issueId)) {
    await transition();
    return true;
  }
  await mkdir(issueMembersDir(), { recursive: true });
  return withFileLock(`${issueMembersPath(issueId)}.closure.lock`, async () => {
    const issue = await readTrackerOpen(issueId);
    if (issue && !issue.open) {
      console.log(`[merge-agent] ${issueId} is already closed in the tracker; its post-merge transition is not repeated`);
      return false;
    }
    await transition();
    return true;
  }, { label: 'issue closure', staleMs: 10 * 60_000, timeoutMs: 10 * 60_000, retryMs: 200 });
}
