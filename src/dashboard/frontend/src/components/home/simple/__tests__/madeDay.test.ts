/** PAN-8320 (D-4): the day of a thing in words. Every time here is a local one, as the person sees it. */
import { describe, expect, it } from 'vitest';
import { dayWords } from '../madeDay';

const local = (...parts: [number, number, number, number?, number?]) => new Date(...parts);
const words = (then: Date, now: Date) => dayWords(then.toISOString(), now.getTime());

describe('dayWords', () => {
  const SUNDAY = local(2027, 0, 10, 12);

  it.each([
    ['this morning', local(2027, 0, 10, 0, 1), 'today'],
    ['later than now', local(2027, 0, 12), 'today'],
    ['yesterday morning', local(2027, 0, 9, 0, 1), 'yesterday'],
    ['two days ago', local(2027, 0, 8, 23, 59), 'on Friday'],
    ['six days ago', local(2027, 0, 4, 1), 'on Monday'],
    ['seven days ago', local(2027, 0, 3, 23), 'on January 3'],
    ['in another year', local(2026, 0, 3), 'on January 3, 2026'],
    ['last week, in another year', local(2026, 11, 31), 'on December 31, 2026'],
  ])('%s', (_name, then, line) => {
    expect(words(then, SUNDAY)).toBe(line);
  });

  it('changes at midnight, not after 24 hours', () => {
    const late = local(2027, 0, 9, 23, 59);
    expect(words(late, local(2027, 0, 9, 23, 59))).toBe('today');
    expect(words(late, local(2027, 0, 10, 0, 0))).toBe('yesterday');
  });

  it.each([
    ['23 hours', local(2027, 2, 14, 0, 30), local(2027, 2, 15, 0, 0)],
    ['25 hours', local(2027, 10, 7, 0, 0), local(2027, 10, 8, 23, 59)],
  ])('counts a day of %s as one', (_name, then, now) => {
    expect(words(then, now)).toBe('yesterday');
  });
});
