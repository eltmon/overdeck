import { describe, expect, it } from 'vitest';
import { loadFixtureDir } from '../../../../evals/lib/fixtures.js';
import { parseMissingBehaviorCase, scoreMissingBehavior } from '../../../../evals/lib/missing-behavior-scorer.js';

const cases = loadFixtureDir('evals/fixtures/missing-behavior').map(({ data }) => parseMissingBehaviorCase(data));
const { expectedGaps } = cases.find(({ id }) => id === 'gap')!;
const row = (expected: string) => ({ expected });

describe('scoreMissingBehavior', () => {
  it('keeps a missed gap and an unrelated open row as two numbers', () => {
    expect(scoreMissingBehavior([row('The board shows a new color')], expectedGaps)).toEqual({ expectedGaps: 1, reportedGaps: 1, missed: 1, falsePositives: 1 });
  });

  it.each([
    'A distinct event on the same issue starts a run',
    'Every new event on an issue that already has a RUN starts its own',
  ])('finds the gap in "%s"', (text) => {
    expect(scoreMissingBehavior([row(text)], expectedGaps)).toMatchObject({ missed: 0, falsePositives: 0 });
  });

  it.each(['The same event delivered twice starts no second run', 'Two events at the same moment are both stored'])('does not take "%s" for the gap', (text) => {
    expect(scoreMissingBehavior([row(text)], expectedGaps)).toMatchObject({ missed: 1, falsePositives: 1 });
  });

  it('counts two rows for one gap as no false positive', () => {
    const rows = [row('A distinct event starts a run'), row('A different event starts a run')];
    expect(scoreMissingBehavior(rows, expectedGaps)).toEqual({ expectedGaps: 1, reportedGaps: 2, missed: 0, falsePositives: 0 });
  });

  it('counts every open row of a plan without gaps as a false positive', () => {
    expect(scoreMissingBehavior([row('A distinct event starts a run')], [])).toEqual({ expectedGaps: 0, reportedGaps: 1, missed: 0, falsePositives: 1 });
    expect(scoreMissingBehavior([], [])).toMatchObject({ missed: 0, falsePositives: 0 });
  });
});

it('refuses a case without labels', () => {
  expect(() => parseMissingBehaviorCase({ ...cases[0], expectedGaps: undefined })).toThrow(/Invalid missing-behavior case/);
});
