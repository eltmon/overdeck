import { describe, expect, it } from 'vitest';
import { dayLabel, monthIndex, monthLabel } from '../core/months.js';

describe('monthLabel', () => {
  it('labels months in UTC across a month boundary', () => {
    const lastMinute = Date.UTC(2026, 7, 31, 23, 59) / 1000;
    expect(monthLabel(lastMinute)).toBe('August 2026');
    expect(monthLabel(lastMinute + 60)).toBe('September 2026');
  });

  it('gives equal indexes exactly when labels match', () => {
    const a = Date.UTC(2026, 0, 1) / 1000;
    const b = Date.UTC(2026, 0, 31, 23) / 1000;
    const c = Date.UTC(2026, 1, 1) / 1000;
    expect(monthIndex(a)).toBe(monthIndex(b));
    expect(monthIndex(c)).toBe(monthIndex(a) + 1);
    expect(monthIndex(Date.UTC(2027, 0, 1) / 1000)).toBe(monthIndex(a) + 12);
  });

  it('formats a UTC day label', () => {
    expect(dayLabel(1768701324)).toBe('18 Jan 2026');
  });
});
