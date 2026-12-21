/**
 * Spanning-issue exclusions (PAN-6944, PRD Appendix A rule "Exclude").
 *
 * An issue with attached member projects merges through its full merge set.
 * It cannot use the legacy single-PR workflows: the merge train, batch
 * promotion, strike review, swarm slots or PR workspace adoption. Each of those
 * paths asks here before any mutation and refuses or skips the issue with one
 * reason text, so the operator sees the same words wherever it is refused.
 *
 * The test is `hasRegisteredMembers`: one stat for an ordinary issue. A single
 * issue refusal lets an unreadable record throw (`spanningExclusion`); a filter
 * over many issues treats an unreadable record as spanning and logs it
 * (`excludedAsSpanning`), so one bad record never blanks a list of ordinary
 * issues and never lets the bad one through.
 */
import { hasRegisteredMembers } from './issue-members.js';

/** The refusal text for a spanning issue on a legacy workflow named by `path`. */
export function spanningRefusal(path: string): string {
  return `Issues with attached member projects cannot use ${path}`;
}

/**
 * The refusal text when `issueId` spans registered projects, else null.
 * Throws `IncompleteMembershipError` when the membership record is unreadable.
 */
export function spanningExclusion(issueId: string, path: string): string | null {
  return hasRegisteredMembers(issueId) ? spanningRefusal(path) : null;
}

/** For list filters: true when the issue spans, or when its membership record cannot be read (fail closed). */
export function excludedAsSpanning(issueId: string): boolean {
  try {
    return hasRegisteredMembers(issueId);
  } catch (error) {
    console.warn(`[members] excluding ${issueId}: ${error instanceof Error ? error.message : String(error)}`);
    return true;
  }
}
