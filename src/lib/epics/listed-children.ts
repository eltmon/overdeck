/**
 * The child tickets a GitHub epic lists in its body (PAN-6922, PAN-7137). The
 * epic counts (`epic-progress.ts`) and the GitHub client's child read share it,
 * so the count and the list agree.
 */

/** A list item that starts with an issue number: `- #12`, `- [x] #12`, `1. **#12`. */
const CHILD_LINE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?(?:\*\*)?#(\d+)\b/gm;

/** The issue numbers an epic's body lists, in order, without repeats and without the epic itself. */
export function listedChildNumbers(body: string | null | undefined, ownNumber: number): number[] {
  const numbers = new Set([...(body ?? '').matchAll(CHILD_LINE)].map((match) => Number(match[1])));
  numbers.delete(ownNumber);
  return [...numbers];
}
