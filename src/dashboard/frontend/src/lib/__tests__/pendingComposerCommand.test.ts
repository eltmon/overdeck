import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PENDING_COMPOSER_COMMAND_KEY,
  takePendingComposerCommand,
  writePendingComposerCommand,
} from '../pendingComposerCommand';

beforeEach(() => {
  sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('pendingComposerCommand (PAN-6034)', () => {
  it('returns a fresh command for its conversation once', () => {
    writePendingComposerCommand({ conversationName: 'conv-a', command: '/pan status' });
    expect(takePendingComposerCommand('conv-a')).toBe('/pan status');
    expect(takePendingComposerCommand('conv-a')).toBeNull();
  });

  it("leaves another conversation's record in place", () => {
    writePendingComposerCommand({ conversationName: 'conv-a', command: '/pan status' });
    expect(takePendingComposerCommand('conv-b')).toBeNull();
    expect(sessionStorage.getItem(PENDING_COMPOSER_COMMAND_KEY)).not.toBeNull();
  });

  it('drops a record older than 120 seconds', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T12:00:00Z'));
    writePendingComposerCommand({ conversationName: 'conv-a', command: '/pan status' });
    vi.setSystemTime(new Date('2026-12-05T12:02:01Z'));
    expect(takePendingComposerCommand('conv-a')).toBeNull();
    expect(sessionStorage.getItem(PENDING_COMPOSER_COMMAND_KEY)).toBeNull();
  });
});
