/** PAN-8481: when a question is long overdue, and the words for people who cannot answer it. */
import { describe, expect, it } from 'vitest';

import { isQuestionOverdue, WAITS_FOR_OPERATOR } from '../question-places.js';

describe('question places', () => {
  it('a question is overdue 4 hours after it was asked, and not a moment before', () => {
    const asked = Date.UTC(2027, 0, 1, 8);
    expect(isQuestionOverdue(asked, Date.UTC(2027, 0, 1, 11, 59, 59, 999))).toBe(false);
    expect(isQuestionOverdue(asked, Date.UTC(2027, 0, 1, 12))).toBe(true);
  });

  it('a time that cannot be read is never overdue', () => {
    expect(isQuestionOverdue(Date.parse('yesterday'), Date.now())).toBe(false);
  });

  it('the sentence says that the reader has nothing to do', () => {
    expect(WAITS_FOR_OPERATOR).toBe('This waits for a decision by the person who runs Overdeck. You do not need to do anything.');
  });
});
