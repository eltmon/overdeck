/**
 * How a pull request's text refers to its issue (PAN-7259).
 *
 * Every pull request that Overdeck opens for an issue's plan carries a reference
 * line, which close-out reads as "this is the pull request of the issue's plan",
 * next to GitHub's own closing references. It also says "Closes #n" where that
 * is safe (`closing-reference.ts`, PAN-8472), and "Part of #n" where the pull
 * request does not finish the issue.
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

const CLOSING_WORD = '(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)';
/** A line that can refer to a ticket. "Part 1" may have its "of #n" on the next line. */
const REFERENCE_LINE = new RegExp(`\\b${CLOSING_WORD}\\b|\\bpart(?:\\s+\\w+)?(?:\\s+of\\b|\\s*$)|\\*\\*Issue:\\*\\*`, 'i');
/** What GitHub reads no reference in. Leftmost first, so a comment mark in code is code. A comment without an end goes to the end of the text, which also keeps the time linear. */
const COMMENT_OR_CODE = /<!--.*?(?:-->|$)|`[^`\n]*`/gs;
/** More than this is a text that talks about tickets, not one that names its own. */
const MAX_REFERENCE_LINES = 2_000;

/**
 * The lines of a pull request's body that can name its ticket, each with the line after it, because a reference can wrap.
 * '' when there is none; null when they are too long to keep, so that nobody judges by a part of them.
 */
export function referenceLinesOf(body: string): string | null {
  // A comment can span lines, so it goes before the split. Code stays: `closesIssue` ignores it by itself.
  const lines = body.replace(COMMENT_OR_CODE, (text) => (text.startsWith('`') ? text : ' ')).split(/\r?\n/);
  const refers = lines.map((line) => REFERENCE_LINE.test(line));
  const kept = lines.filter((_, index) => refers[index] || refers[index - 1]).join('\n');
  return kept.length > MAX_REFERENCE_LINES ? null : kept;
}

/** Whether the text closes the issue as GitHub reads it: "Closes #n", "fixes: owner/repo#n", or the issue's URL. GitHub ignores a reference in code or in a comment. */
export function closesIssue(text: string, issueId: string): boolean {
  const number = extractNumber(issueId);
  if (number === null || staysWhole(issueId)) return false;
  const reference = new RegExp(`\\b${CLOSING_WORD}(?:\\s*:\\s*|\\s+)(?:(?:[\\w.-]+/[\\w.-]+)?#|https?://[^\\s/]+/[\\w.-]+/[\\w.-]+/issues/)${number}(?!\\d)`, 'i');
  return reference.test(text.replace(COMMENT_OR_CODE, ' '));
}

/** Whether a merged pull request with this text finishes the issue: the rule of `partialHold` in `lifecycle/close-out-holds.ts`. */
export function finishesIssue(text: string, issueId: string): boolean {
  return closesIssue(text, issueId) || (isPlanPullRequestBody(text, issueId) && !saysPartOfIssue(text, issueId));
}

/** The files that an `evidence/<issue>` branch holds. */
export const PICTURE_OR_RECORDING = /\.(?:png|jpe?g|gif|webp|avif|svg|mp4|webm|mov)$/i;

/** Whether a branch name carries the issue's id: `feature/pan-7199`, `pan-7199-next`, `fix/pan-7199-x`. */
export function branchNamesIssue(branch: string, issueId: string): boolean {
  return new RegExp(`(^|[^a-z0-9])${issueId.toLowerCase()}(?!\\d)`).test(branch.toLowerCase());
}
