import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { announce, installAnnouncer, markAnnounced, resetAnnouncerForTests } from './announcer';

const regions = () => [...document.querySelectorAll<HTMLElement>('[data-testid="announcer"]')];
const spoken = () => [...regions()[0]!.querySelectorAll('p')].map((line) => line.textContent);

beforeEach(() => {
  vi.useFakeTimers();
  resetAnnouncerForTests();
  installAnnouncer();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('announcer (PAN-8432)', () => {
  it('makes one polite live region without a role', () => {
    installAnnouncer();
    expect(regions()).toHaveLength(1);
    expect(regions()[0]).toHaveAttribute('aria-live', 'polite');
    expect(regions()[0]).not.toHaveAttribute('role');
  });

  it('speaks one key once', () => {
    announce('Message sent.', 'sent:1');
    announce('Message sent.', 'sent:1');
    expect(spoken()).toEqual([]);
    vi.advanceTimersByTime(250);
    expect(spoken()).toEqual(['Message sent.']);
    announce('Message sent.', 'sent:1');
    vi.advanceTimersByTime(250);
    expect(spoken()).toEqual(['Message sent.']);
  });

  it('makes each of several equal texts differ from the one before', () => {
    announce('Message sent.', 'sent:1');
    announce('Message sent.', 'sent:2');
    announce('Message sent.');
    vi.advanceTimersByTime(250);
    expect(spoken()).toEqual(['Message sent.', 'Message sent.\u00a0', 'Message sent.']);
  });

  it('keeps silent when something else spoke the key before the text came', () => {
    announce('Permission needed.', 'perm');
    vi.advanceTimersByTime(200);
    markAnnounced('perm');
    vi.advanceTimersByTime(1_000);
    announce('Permission needed.', 'perm');
    vi.advanceTimersByTime(1_000);
    expect(spoken()).toEqual([]);
  });

  it('removes the text after 3 seconds', () => {
    announce('Message sent.');
    vi.advanceTimersByTime(250 + 2_999);
    expect(spoken()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(spoken()).toHaveLength(0);
  });
});
