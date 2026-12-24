import { describe, expect, it } from 'vitest';
import { listedChildNumbers } from '../../../../src/lib/epics/listed-children.js';

describe('listedChildNumbers', () => {
  it('reads list items that start with an issue number, in order, and no prose', () => {
    const body = ['Intro mentions #15.', '- #12', '- [x] #13', '1. **#14 the third**', 'See also #15 and - #16 inline.'].join('\n');

    expect(listedChildNumbers(body, 1)).toEqual([12, 13, 14]);
  });

  it('returns a repeated number once and leaves the own number out', () => {
    expect(listedChildNumbers('- #12\n- #7\n* [ ] #12\n+ #9', 7)).toEqual([12, 9]);
  });

  it('answers an empty list for a missing or empty body', () => {
    expect(listedChildNumbers(null, 1)).toEqual([]);
    expect(listedChildNumbers(undefined, 1)).toEqual([]);
    expect(listedChildNumbers('', 1)).toEqual([]);
  });
});
