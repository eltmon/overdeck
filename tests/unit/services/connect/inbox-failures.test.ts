/**
 * PAN-5701: wrong-secret inbox requests are limited per client IP.
 */
import { describe, expect, it } from 'vitest';
import { INBOX_FAILURES_PER_MINUTE, InboxFailureWindow, inboxClientKey } from '../../../../services/connect/src/inbox-failures.ts';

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

describe('inboxClientKey (PAN-5701)', () => {
  it('keeps IPv4 as is and keys IPv6 by its /64', () => {
    expect(inboxClientKey('203.0.113.9')).toBe('203.0.113.9');
    expect(inboxClientKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(inboxClientKey('2001:DB8:1:2:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(inboxClientKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(inboxClientKey('::1')).toBe('0:0:0:0::/64');
    expect(inboxClientKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(inboxClientKey('::FFFF:198.51.100.1')).toBe('198.51.100.1');
  });
});
