import { afterEach, describe, expect, it } from 'vitest';
import { parseLimitResetText, parseTryAgainText } from '../limit-reset-text.js';

describe('parseLimitResetText (PAN-4641)', () => {
  const originalTz = process.env.TZ;

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('rolls a passed time of day to the next day in the named zone', () => {
    expect(parseLimitResetText("You've hit your session limit · resets 9am (America/New_York)", new Date('2026-08-31T20:00:00Z')))
      .toBe('2026-09-01T13:00:00.000Z');
  });

  it('parses minutes on a time later the same day', () => {
    expect(parseLimitResetText('resets 12:30pm (America/New_York)', new Date('2026-08-27T15:38:26Z')))
      .toBe('2026-08-27T16:30:00.000Z');
  });

  it('parses a month and day (matches the recorded quotaLimits.resetsAt 1790881200)', () => {
    const iso = parseLimitResetText("You've hit your weekly limit · resets Oct 1, 3pm (America/New_York)", new Date('2026-09-24T12:00:00Z'));
    expect(iso).toBe('2026-10-01T19:00:00.000Z');
    expect(Date.parse(iso!) / 1000).toBe(1790881200);
  });

  it('falls back to the process zone for an unknown zone name', () => {
    process.env.TZ = 'UTC';
    expect(parseLimitResetText('resets 9am (Mars/Base)', new Date('2026-08-31T05:00:00Z')))
      .toBe('2026-08-31T09:00:00.000Z');
  });

  it('returns null for a proxied 429 without a reset phrase', () => {
    expect(parseLimitResetText('API Error: Request rejected (429) · Provider returned error', new Date('2026-08-31T05:00:00Z')))
      .toBeNull();
  });
});

describe('parseTryAgainText (PAN-6057)', () => {
  const originalTz = process.env.TZ;
  const at = new Date('2026-09-02T13:58:53Z');

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('parses a later time today in server local time and adds the dropped minute (reset-text.ac1)', () => {
    process.env.TZ = 'UTC';
    const text = "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at 2:48 PM.";
    expect(parseTryAgainText(text, at)).toBe('2026-09-02T14:49:00.000Z');
  });

  it('rolls a passed time of day to tomorrow', () => {
    process.env.TZ = 'UTC';
    expect(parseTryAgainText('try again at 9:15 AM.', at)).toBe('2026-09-03T09:16:00.000Z');
  });

  it('uses the server zone for the wall time', () => {
    process.env.TZ = 'America/New_York';
    expect(parseTryAgainText('try again at 2:48 PM.', at)).toBe('2026-09-02T18:49:00.000Z');
  });

  it('parses a dated reset with an ordinal day and a year (reset-text.ac2)', () => {
    process.env.TZ = 'UTC';
    expect(parseTryAgainText("You've hit your usage limit. Try again at Jan 2nd, 2027 3:05 PM.", at)).toBe('2027-01-02T15:06:00.000Z');
  });

  it('parses a relative delay without adding slack (reset-text.ac3)', () => {
    expect(parseTryAgainText('Rate limit reached. Please try again in 5 minutes.', at)).toBe('2026-09-02T14:03:53.000Z');
    expect(parseTryAgainText('try again in 2 hours', at)).toBe('2026-09-02T15:58:53.000Z');
    expect(parseTryAgainText('try again in 30 seconds', at)).toBe('2026-09-02T13:59:23.000Z');
  });

  it('returns null for text without a try-again phrase (reset-text.ac3)', () => {
    expect(parseTryAgainText("You've hit your weekly limit · resets 9am (America/New_York)", at)).toBeNull();
    expect(parseTryAgainText('API Error: 429 Too Many Requests', at)).toBeNull();
  });
});
