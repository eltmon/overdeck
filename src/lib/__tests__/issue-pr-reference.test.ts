/** PAN-6605: US100 and DE100 share the number, so a pull request text names a Rally issue by its whole id. */
import { describe, expect, it } from 'vitest';

import { branchNamesIssue, closesIssue, finishesIssue, isPlanPullRequestBody, issueReferenceLine, referenceLinesOf, saysPartOfIssue } from '../issue-pr-reference.js';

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

describe('referenceLinesOf (PAN-8314)', () => {
  it('keeps the lines that can name a ticket, each with the line after it', () => {
    expect(referenceLinesOf('**Issue:** #8314\r\n\r\n## Summary\r\nA text.\nCloses\n#8314\nMore text.')).toBe('**Issue:** #8314\n\nCloses\n#8314');
    expect(referenceLinesOf('A text.\n\nPart 1 of #8314.')).toBe('Part 1 of #8314.');
    expect(saysPartOfIssue(referenceLinesOf('Intro\nPart 1\nof #8314\nEnd')!, 'PAN-8314')).toBe(true);
  });

  it('leaves out a comment, also one that spans lines, and keeps code', () => {
    expect(referenceLinesOf('Text\n<!--\nCloses #8314\n-->\nMore')).toBe('');
    expect(referenceLinesOf('<!-- Closes #1 -->\nCloses #2')).toBe('Closes #2');
    expect(referenceLinesOf('Closes #1\n<!-- no end\nCloses #2')).toBe('Closes #1\n ');
    expect(closesIssue(referenceLinesOf('A `<!--` mark\nCloses #8314\nand `-->`')!, 'PAN-8314')).toBe(true);
    expect(closesIssue(referenceLinesOf('It says `Closes #8314`.')!, 'PAN-8314')).toBe(false);
  });

  it('reads a hostile text in linear time', () => {
    // Quadratic time takes minutes here, far over the time limit of a test.
    expect(referenceLinesOf('<!-- '.repeat(400_000))).toBe('');
  });

  it('is empty when no line does, and null when they are too long', () => {
    expect(referenceLinesOf('')).toBe('');
    expect(referenceLinesOf('A text about a party of ten and a prefix.')).toBe('');
    expect(referenceLinesOf(`${'x'.repeat(5_000)}\n\nCloses #1`)).toBe('Closes #1');
    expect(referenceLinesOf(`Closes #1 ${'x'.repeat(1_990)}`)).toHaveLength(2_000);
    expect(referenceLinesOf(`Closes #1 ${'x'.repeat(1_991)}`)).toBeNull();
  });
});

describe('closesIssue (PAN-8314)', () => {
  it('reads each closing word with a number, a repository or a URL', () => {
    for (const word of ['close', 'closes', 'Closed', 'fix', 'fixes', 'FIXED', 'resolve', 'resolves', 'resolved']) expect(closesIssue(`${word} #8314.`, 'PAN-8314')).toBe(true);
    for (const text of ['Closes: #8314', 'Closes\n#8314', 'closes o/r#8314', 'Fixes https://github.com/o/r/issues/8314']) expect(closesIssue(text, 'PAN-8314')).toBe(true);
  });

  it('takes the whole number only, and no other reference', () => {
    expect(closesIssue('Closes #8314', 'PAN-83')).toBe(false);
    expect(closesIssue('Closes #8314', 'PAN-831')).toBe(false);
    expect(closesIssue('Closes #83', 'PAN-8314')).toBe(false);
    for (const text of ['See #8314', 'Closes #1, #8314', 'It closes the gap of #8314', 'encloses #8314', 'Fixes https://github.com/o/r/pull/8314']) expect(closesIssue(text, 'PAN-8314')).toBe(false);
  });

  it('ignores code and comments, as GitHub does, and an id that stays whole', () => {
    expect(closesIssue('A later one says `Closes #8314`.', 'PAN-8314')).toBe(false);
    expect(closesIssue('<!-- Closes #8314 -->', 'PAN-8314')).toBe(false);
    expect(closesIssue('Closes #100', 'US100')).toBe(false);
  });
});

it('finishesIssue: a closing word or the plan line, but not a part (PAN-8314)', () => {
  expect(finishesIssue('Closes #8314', 'PAN-8314')).toBe(true);
  expect(finishesIssue('Closes #8314', 'PAN-831')).toBe(false);
  expect(finishesIssue(issueReferenceLine('PAN-8314'), 'PAN-8314')).toBe(true);
  expect(finishesIssue(`${issueReferenceLine('PAN-8314')}\n\nPart of #8314`, 'PAN-8314')).toBe(false);
  expect(finishesIssue('', 'PAN-8314')).toBe(false);
});
