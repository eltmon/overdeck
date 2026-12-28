/** PAN-6605: US100 and DE100 share the number, so a pull request text names a Rally issue by its whole id. */
import { describe, expect, it } from 'vitest';

import { branchNamesIssue, isPlanPullRequestBody, issueReferenceLine, saysPartOfIssue } from '../issue-pr-reference.js';

describe('the issue line of a pull request body', () => {
  it('names a Rally issue by its whole id, and a dashed one by its number as before', () => {
    expect(issueReferenceLine('us100')).toBe('**Issue:** US100');
    expect(issueReferenceLine('PAN-7')).toBe('**Issue:** #7');
  });

  it('belongs to its own issue only', () => {
    const body = (id: string) => `${issueReferenceLine(id)}\n\n## Acceptance Criteria`;
    expect(isPlanPullRequestBody(body('US100'), 'US100')).toBe(true);
    expect(isPlanPullRequestBody(body('DE100'), 'US100')).toBe(false);
    expect(isPlanPullRequestBody(body('US100'), 'DE100')).toBe(false);
    expect(isPlanPullRequestBody(body('PAN-100'), 'US100')).toBe(false);
  });
});

describe('saysPartOfIssue', () => {
  it('reads a Rally id, and never its number alone', () => {
    expect(saysPartOfIssue('Part of US100.', 'US100')).toBe(true);
    expect(saysPartOfIssue('Part 2 of DE7, US100 and PAN-3', 'us100')).toBe(true);
    expect(saysPartOfIssue('Part of DE100', 'US100')).toBe(false);
    expect(saysPartOfIssue('Part of #100', 'US100')).toBe(false);
    expect(saysPartOfIssue('Part of US1000', 'US100')).toBe(false);
    expect(saysPartOfIssue('Part of DE7. See US100.', 'US100')).toBe(false);
  });

  it('reads a dashed id next to a Rally id as before', () => {
    expect(saysPartOfIssue('Part of US100 and #7', 'PAN-7')).toBe(true);
    expect(saysPartOfIssue('Part of US100', 'PAN-100')).toBe(false);
  });
});

it('branchNamesIssue tells US100 from DE100 and US1000', () => {
  expect(branchNamesIssue('feature/us100', 'US100')).toBe(true);
  expect(['feature/de100', 'feature/us1000'].some((branch) => branchNamesIssue(branch, 'US100'))).toBe(false);
});
