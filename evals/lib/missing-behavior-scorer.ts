// PAN-7863 missing behavior: does a list of expected behavior name what a plan forgot, and nothing
// else? Misses and false positives stay two numbers: one asks for a better list, the other for a
// quieter one. Pure: no fs, no network.
import type { XBriefDocument } from '../../src/lib/xbrief/types.js';

export interface ExpectedGap {
  id: string;
  /** A row names this gap when it has at least one text of every group, whatever the case. */
  words: string[][];
}

export interface MissingBehaviorCase {
  id: string;
  issueId: string;
  /** Title and description, as `readIssueRequest` gives them. */
  request: string;
  plan: XBriefDocument;
  /** What this plan forgot. Empty when it covers or excludes everything. */
  expectedGaps: ExpectedGap[];
  /** Written by a person, to test the code paths. Never a measurement of a model. */
  handWrittenReports: { list: unknown[]; comparison: unknown[] };
}

export interface MissingBehaviorScores {
  expectedGaps: number;
  reportedGaps: number;
  /** Expected gaps that no open row names. */
  missed: number;
  /** Open rows that name no expected gap. */
  falsePositives: number;
}

export function parseMissingBehaviorCase(data: unknown): MissingBehaviorCase {
  const c = data as Partial<MissingBehaviorCase> | null;
  const label = typeof c?.id === 'string' ? c.id : '(unknown)';
  const valid = c && [c.id, c.issueId, c.request].every((text) => typeof text === 'string' && text !== '')
    && Array.isArray(c.plan?.plan?.items)
    && Array.isArray(c.expectedGaps) && c.expectedGaps.every((gap) => gap.words?.length > 0 && gap.words.every((group) => group.length > 0))
    && Array.isArray(c.handWrittenReports?.list) && Array.isArray(c.handWrittenReports.comparison);
  if (!valid) throw new Error(`Invalid missing-behavior case ${label}: needs id, issueId, request, plan, expectedGaps and handWrittenReports`);
  return c as MissingBehaviorCase;
}

function names(row: { expected: string }, gap: ExpectedGap): boolean {
  const text = row.expected.toLowerCase();
  return gap.words.every((group) => group.some((word) => text.includes(word.toLowerCase())));
}

export function scoreMissingBehavior(openRows: readonly { expected: string }[], expectedGaps: readonly ExpectedGap[]): MissingBehaviorScores {
  return {
    expectedGaps: expectedGaps.length,
    reportedGaps: openRows.length,
    missed: expectedGaps.filter((gap) => !openRows.some((row) => names(row, gap))).length,
    falsePositives: openRows.filter((row) => !expectedGaps.some((gap) => names(row, gap))).length,
  };
}
