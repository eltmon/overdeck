/**
 * PAN-6195 — the one-shot request that lands a permission toast's Answer or a
 * Needs-you click on the card even when the panel was left in Terminal mode.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONVERSATION_VIEW_REQUEST_TTL_MS, useConversationViewRequest } from '../conversationViewRequest';

beforeEach(() => {
  vi.useFakeTimers();
  useConversationViewRequest.setState({ name: null, at: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useConversationViewRequest', () => {
  it('consume returns true for a fresh matching request and clears it', () => {
    useConversationViewRequest.getState().request('conv-a');
    expect(useConversationViewRequest.getState().consume('conv-a')).toBe(true);
    expect(useConversationViewRequest.getState().name).toBeNull();
  });

  it('consume returns false for another name and leaves the request in place', () => {
    useConversationViewRequest.getState().request('conv-a');
    expect(useConversationViewRequest.getState().consume('conv-b')).toBe(false);
    expect(useConversationViewRequest.getState().name).toBe('conv-a');
  });

  it('consume returns false for a request older than the TTL', () => {
    useConversationViewRequest.getState().request('conv-a');
    vi.advanceTimersByTime(CONVERSATION_VIEW_REQUEST_TTL_MS + 1);
    expect(useConversationViewRequest.getState().consume('conv-a')).toBe(false);
  });
});
