import { describe, expect, it } from 'vitest';
import { bookWorkSentence, countBookWork, type BookWorkItem } from '../../../../src/lib/orders/book-work.js';

const none = () => undefined;
const items = (count: number, facts: (index: number) => Partial<BookWorkItem> = () => ({})): BookWorkItem[] =>
  Array.from({ length: count }, (_, index) => ({ issue: `PAN-${index + 1}`, ...facts(index) }));

describe('book work', () => {
  it('all landed', () => {
    const work = countBookWork(items(9, () => ({ closed: true })), none);
    expect(work).toEqual({ total: 9, landed: 9, parked: 0, abandoned: 0, remaining: 0 });
    expect(bookWorkSentence(work)).toBe('All 9 landed. Nothing left to start.');
  });

  it('some landed', () => {
    const work = countBookWork(items(8, (index) => ({ closed: index < 5 })), none);
    expect(work).toMatchObject({ landed: 5, remaining: 3 });
    expect(bookWorkSentence(work)).toBe('3 of 8 still to do.');
  });

  it('none landed', () => {
    expect(bookWorkSentence(countBookWork(items(2), none))).toBe('2 of 2 still to do.');
  });

  it('one issue, landed', () => {
    expect(bookWorkSentence(countBookWork(items(1, () => ({ closed: true })), none)))
      .toBe('The only issue landed. Nothing left to start.');
  });

  it('nothing left, with a parked and an abandoned issue', () => {
    const work = countBookWork(items(9, (index) => (
      index === 0 ? { parked: true } : index === 1 ? { closed: true, abandoned: true } : { closed: true })), none);
    expect(work).toEqual({ total: 9, landed: 7, parked: 1, abandoned: 1, remaining: 0 });
    expect(bookWorkSentence(work)).toBe('7 of 9 landed. Nothing left to start.');
  });

  it('counts an abandoned issue as abandoned although its derived state is closed', () => {
    expect(countBookWork([{ issue: 'PAN-1', closed: true, abandoned: true }], () => 'closed'))
      .toMatchObject({ abandoned: 1, landed: 0 });
  });

  it('counts a merged issue that is still open in the tracker as landed', () => {
    expect(countBookWork(items(2), (issue) => (issue === 'PAN-1' ? 'merged' : 'working')))
      .toMatchObject({ landed: 1, remaining: 1 });
  });

  it('an empty book has no sentence', () => {
    expect(bookWorkSentence(countBookWork([], none))).toBeNull();
  });
});
