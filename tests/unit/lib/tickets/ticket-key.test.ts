import { describe, expect, it } from 'vitest';
import { parseTicketKey, textNamesTicket, ticketKeyPattern } from '../../../../src/lib/tickets/ticket-key.js';

describe('parseTicketKey', () => {
  it('parses a trimmed key and uppercases the prefix', () => {
    expect(parseTicketKey(' abc-123 ')).toEqual({ key: 'ABC-123', prefix: 'ABC', number: 123 });
  });

  it('returns null for a Rally id with no hyphen', () => {
    expect(parseTicketKey('F29698')).toBeNull();
  });

  it('returns null for a prefix with no number', () => {
    expect(parseTicketKey('ABC-')).toBeNull();
  });

  it('returns null for a number with no prefix', () => {
    expect(parseTicketKey('-123')).toBeNull();
  });

  it('returns null when the number has a trailing letter', () => {
    expect(parseTicketKey('ABC-12a')).toBeNull();
  });

  it('returns null when the prefix and number are separated by a space', () => {
    expect(parseTicketKey('ABC 123')).toBeNull();
  });
});

describe('ticketKeyPattern', () => {
  const pattern = () => ticketKeyPattern('ABC-123');

  it('does not match a shorter number sharing the prefix', () => {
    expect(pattern().test('ABC-12')).toBe(false);
  });

  it('does not match a longer number sharing the prefix', () => {
    expect(pattern().test('ABC-1234')).toBe(false);
  });

  it('does not match when a letter immediately precedes the key', () => {
    expect(pattern().test('XABC-123')).toBe(false);
  });

  it('does not match when a digit immediately precedes the key', () => {
    expect(pattern().test('9ABC-123')).toBe(false);
  });

  it('matches inside a branch name', () => {
    expect(pattern().test('feature/abc-123-login')).toBe(true);
  });

  it('matches a commit-style prefix', () => {
    expect(pattern().test('ABC-123: fix')).toBe(true);
  });

  it('matches inside brackets', () => {
    expect(pattern().test('[ABC-123]')).toBe(true);
  });

  it('matches after an underscore', () => {
    expect(pattern().test('bugfix_ABC-123')).toBe(true);
  });
});

describe('textNamesTicket', () => {
  it('returns true on repeated calls against the same matching text', () => {
    expect(textNamesTicket('ABC-123: fix', 'ABC-123')).toBe(true);
    expect(textNamesTicket('ABC-123: fix', 'ABC-123')).toBe(true);
  });
});
