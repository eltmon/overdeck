import { describe, expect, it } from 'vitest';
import { gapsOf, needsYouCount, needsYouGapLine, needsYouGapPieces, NO_ISSUE_STATE_GAPS, type IssueStateGaps } from '../needsYouPush';

const some = (count: number, prefix = 'p') => Array.from({ length: count }, (_, i) => ({ key: `${prefix}${i}`, name: `${prefix.toUpperCase()}${i}` }));
const gaps = (over: Partial<IssueStateGaps>): IssueStateGaps => ({ ...NO_ISSUE_STATE_GAPS, ...over });

describe('the line about the projects that a total may be wrong for', () => {
  it.each<[string, Partial<IssueStateGaps>, string | null]>([
    ['nothing', {}, null],
    ['waiting', { waiting: some(1) }, 'Not complete: still reading P0.'],
    ['failed', { failed: some(5) }, 'Not complete: could not read P0, P1, P2 and 2 more.'],
    ['old', { old: some(93) }, '93 projects not checked lately.'],
    ['one old', { old: some(1) }, '1 project not checked lately.'],
    ['one unreadable', { unreadable: some(1) }, 'P0 could not be checked.'],
    ['three unreadable', { unreadable: some(3) }, 'P0, P1, P2 could not be checked.'],
    ['five unreadable', { unreadable: some(5) }, 'P0, P1, P2 and 2 more could not be checked.'],
    ['one old and one unreadable', { old: some(1), unreadable: some(1, 'u') }, '1 project not checked lately; U0 could not be checked.'],
    ['waiting and old', { waiting: some(1), old: some(2, 'o') }, 'Not complete: still reading P0; 2 projects not checked lately.'],
  ])('says %s', (_what, over, line) => {
    expect(needsYouGapLine(gaps(over))).toBe(line);
  });

  it('marks only the names of the unreadable projects, at most three (PAN-7746)', () => {
    const pieces = needsYouGapPieces(gaps({ failed: some(1, 'f'), unreadable: some(5) }));
    expect(pieces.flatMap(({ projectKey }) => projectKey ?? [])).toEqual(['p0', 'p1', 'p2']);
  });

  it('adds "+" only for what can only grow (PAN-7680 D-11)', () => {
    expect(needsYouCount(7, gaps({ old: some(93), unreadable: some(5) }))).toBe(7);
    expect(needsYouCount(7, gaps({ failed: some(1) }))).toBe('7+');
  });

  it('keeps the gaps of one project for a list of one project', () => {
    const all = gaps({ waiting: some(1, 'w'), old: some(2, 'o'), unreadable: some(2, 'u') });
    expect(gapsOf(all, 'o1')).toEqual(gaps({ old: [{ key: 'o1', name: 'O1' }] }));
    expect(gapsOf(all, 'u0')).toEqual(gaps({ unreadable: [{ key: 'u0', name: 'U0' }] }));
    expect(gapsOf(all, null)).toEqual(all);
  });
});
