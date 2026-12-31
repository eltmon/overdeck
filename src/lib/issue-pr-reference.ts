/**
 * How a pull request's text refers to its issue (PAN-7259).
 *
 * Overdeck's own pull requests carry a non-closing line on purpose: a closing
 * keyword hands close authority to GitHub, which races the pipeline's
 * close-out (2026-06-11). So close-out reads that line as "this is the pull
 * request of the issue's plan", next to GitHub's own closing references.
 */
import { extractNumber } from './issue-id.js';
import { isRallyId, RALLY_ID } from './issue-id-pattern.js';
import { splitProjectOf } from './projects/issues-repo.js';

/** A Rally id stays whole, because US100 and DE100 share the number. So does one of a ticket that is not in the repository of the code, where `#12` is something else (PAN-8020). */
const staysWhole = (issueId: string): boolean => isRallyId(issueId) || splitProjectOf(issueId) !== null;

/** The line that opens the body of every pull request Overdeck opens for an issue's plan. */
export function issueReferenceLine(issueId: string): string {
  if (staysWhole(issueId)) return `**Issue:** ${issueId.toUpperCase()}`;
  return `**Issue:** #${extractNumber(issueId) ?? issueId}`;
}

/**
 * "Part of #7191 and #7178": the pull request delivers a part of each named
 * issue. It opens a line or a sentence; a text that quotes another pull request
 * ("Part of #7176") says nothing about its own.
 */
const PART_OF = new RegExp(`(?:^|[.!?:;)]\\s+)(?:[-*>]\\s+)?(?:\\*\\*)?part(?:\\s+\\w+)?\\s+of\\s+((?:${RALLY_ID}|(?:[a-z]+-|#)\\d+|[\\s,&]|\\band\\b)+)`, 'gim');

/** Whether the body calls itself a part of the issue: "Part of #n", "Part 1 of PAN-n". */
export function saysPartOfIssue(body: string, issueId: string): boolean {
  const number = extractNumber(issueId);
  if (number === null) return false;
  const id = staysWhole(issueId) ? new RegExp(`\\b${issueId}\\b`, 'i') : new RegExp(`(?:#|\\b${issueId.replace(/\d+$/, '')})${number}(?!\\d)`, 'i');
  return [...body.matchAll(PART_OF)].some((match) => id.test(match[1] ?? ''));
}

/** Whether the body is one Overdeck wrote for this issue's plan. */
export function isPlanPullRequestBody(body: string, issueId: string): boolean {
  const line = issueReferenceLine(issueId);
  return body.split(/\r?\n/).some((text) => text.trim() === line);
}

/** Whether a branch name carries the issue's id: `feature/pan-7199`, `pan-7199-next`, `fix/pan-7199-x`. */
export function branchNamesIssue(branch: string, issueId: string): boolean {
  return new RegExp(`(^|[^a-z0-9])${issueId.toLowerCase()}(?!\\d)`).test(branch.toLowerCase());
}
