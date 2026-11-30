/**
 * PAN-5701: wrong-secret inbox requests are limited per client IP.
 */
import { describe, expect, it } from 'vitest';
import { INBOX_FAILURES_PER_MINUTE, InboxFailureWindow } from '../../../../services/connect/src/inbox-failures.ts';

describe('InboxFailureWindow (PAN-5701)', () => {
  it('blocks an IP after the limit within a minute, per IP, and frees it after the minute', () => {
    const window = new InboxFailureWindow();
    for (let i = 0; i < INBOX_FAILURES_PER_MINUTE; i++) {
      expect(window.blocked('203.0.113.9', i)).toBe(false);
      window.record('203.0.113.9', i);
    }
    expect(window.blocked('203.0.113.9', 100)).toBe(true);
    expect(window.blocked('198.51.100.1', 100)).toBe(false);
    expect(window.blocked('203.0.113.9', 60_000 + INBOX_FAILURES_PER_MINUTE)).toBe(false);
  });
});
