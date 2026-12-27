import { describe, expect, it } from 'vitest';
import { closesByItself, mergedWords } from './mergedWords';

// Local parts, so that the time zone of the machine does not matter.
const NOW = new Date(2026, 11, 26, 17, 0).getTime();
const at = (day: number, hour: number, minute: number) => ({ status: 'scheduled' as const, closesAt: new Date(2026, 11, day, hour, minute).toISOString() });
const UNKNOWN = { text: 'Merged', next: null, title: 'Merged. It is not known yet when the issue closes.', needsYou: false };

describe('mergedWords (PAN-7452)', () => {
  it('says only Merged while nothing is known', () => {
    expect(mergedWords(undefined, NOW)).toEqual(UNKNOWN);
  });

  it('says that the change waits for a restart', () => {
    expect(mergedWords({ status: 'not-live', details: 'build 1111' }, NOW)).toEqual({
      text: 'Merged, waits for a restart',
      next: 'waits for a restart',
      title: 'The running Overdeck does not have this change yet. After it does, the issue closes by itself.',
      needsYou: false,
    });
  });

  it.each([
    [at(26, 17, 44), 'closes by itself in 44 min'],
    [at(26, 9, 5), null],
    [at(28, 9, 10), 'closes by itself in 1d 16h'],
    [at(26, 18, 0), 'closes by itself in 1h 0m'],
    [at(26, 17, 0), 'closes by itself soon'],
    // A few minutes late is normal; after 15 the pass does not run.
    [at(26, 16, 45), 'closes by itself soon'],
    [at(26, 16, 44), null],
    [{ status: 'scheduled' as const }, null],
  ])('%j: %s', (closeOut, next) => {
    expect(mergedWords(closeOut, NOW)).toEqual(next === null ? UNKNOWN : {
      text: `Merged, ${next}`, next, title: 'Nothing to do. Overdeck looks every 5 minutes, so it can be a few minutes later.', needsYou: false,
    });
  });

  it('says Live after a wait for the restart', () => {
    expect(mergedWords(at(26, 17, 39), NOW, true).text).toBe('Live, closes by itself in 39 min');
    expect(mergedWords(undefined, NOW, true)).toEqual(UNKNOWN);
  });

  it('gives the short reason of a hold, and the full one in the title', () => {
    expect(mergedWords({ status: 'held', reason: 'it is parked', details: 'The issue has the label "parked".' }, NOW)).toEqual({
      text: 'Merged, not closed: it is parked',
      next: 'not closed: it is parked',
      title: 'The issue has the label "parked". Overdeck looks again by itself.',
      needsYou: false,
    });
    expect(mergedWords({ status: 'held', reason: 'r', details: 'PR #8 is not merged', needsYou: true }, NOW))
      .toMatchObject({ title: 'PR #8 is not merged. Overdeck looks again by itself.', needsYou: true });
  });

  it('says when a person has to close it', () => {
    expect(mergedWords({ status: 'manual', details: 'Automatic close-out is off in Settings.' }, NOW)).toEqual({
      text: 'Merged, close it yourself',
      next: 'close it yourself',
      title: 'Automatic close-out is off in Settings. Use Close out in the Actions menu.',
      needsYou: false,
    });
  });
});

describe('closesByItself (PAN-7452)', () => {
  it.each([
    [{ status: 'not-live' as const }, true],
    [at(26, 17, 44), true],
    [{ status: 'held' as const, reason: 'r' }, true],
    [{ status: 'held' as const, reason: 'r', needsYou: true as const }, false],
    [{ status: 'manual' as const }, false],
    [at(26, 12, 0), false],
    [undefined, false],
  ])('%j: %s', (closeOut, expected) => {
    expect(closesByItself(closeOut, NOW)).toBe(expected);
  });
});
