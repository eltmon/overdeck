import { describe, expect, it } from 'vitest';
import { approvedAfterScheduling } from '../auto-merge-config.js';

describe('approvedAfterScheduling (PAN-7368, PAN-7389)', () => {
  const row = { scheduledAt: '2026-12-24T12:00:00Z' };
  const now = Date.parse('2026-12-24T12:03:00Z');
  it.each([
    ['given again after the row', '2026-12-24T12:02:00Z', true],
    ['the one the row was scheduled for', '2026-12-24T11:59:30Z', false],
    ['the same one, by a clock that is 3 s ahead', '2026-12-24T12:00:03Z', false],
    ['still in the future', '2026-12-24T12:30:00Z', false],
    ['without a time', undefined, false],
  ])('an approval %s', (_name, approvedAt, expected) => {
    expect(approvedAfterScheduling(approvedAt, row, now)).toBe(expected);
  });
});
