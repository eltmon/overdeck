/**
 * PAN-7121 WI-5 (FR-7): the dashboard says why when a handoff it started fails
 * and the server removed the conversation, and a deep link to it stops on 410.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('../../../lib/panesStore', () => ({
  closeConversationPanes: vi.fn(),
}));

import { toast } from 'sonner';
import { useConversationMutations } from '../useConversationMutations';
import { usePriorityConversation } from '../usePriorityConversation';
import type { Conversation } from '../ConversationList';

const fetchMock = vi.fn();

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function wrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

const SOURCE: Conversation = {
  id: 1,
  name: 'source',
  tmuxSession: 'conv-source',
  status: 'active',
  cwd: '/tmp/wherever',
  issueId: null,
  createdAt: new Date().toISOString(),
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: true,
  projectKey: null,
  title: 'Source',
};

function submitHandoff() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const view = renderHook(() => useConversationMutations(null, vi.fn()), { wrapper: wrapper(client) });
  act(() => {
    view.result.current.submitFork(SOURCE, 'claude-opus-5-5', 'claude-haiku-5-5', 'handoff', false, false, undefined, undefined, undefined, 'carry on', 'external');
  });
  return { invalidate };
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('handoff outcome toast (PAN-7121)', () => {
  it('shows the reason and that no conversation was kept when the server later answers 410', async () => {
    fetchMock
      .mockResolvedValueOnce(answer(200, { success: true, conversation: { id: 9, name: '20261223-ab12' } }))
      .mockResolvedValueOnce(answer(410, { error: 'spawn failed', code: 'handoff-failed' }));
    const { invalidate } = submitHandoff();

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(toast.success).toHaveBeenCalled();
    invalidate.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });

    expect(fetchMock.mock.calls[1][0]).toBe('/api/conversations/20261223-ab12');
    expect(toast.error).toHaveBeenCalledWith('Handoff failed: spawn failed No conversation was kept.', { duration: 10000 });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conversations'] });
  });

  it('shows no toast when the handoff conversation finished', async () => {
    fetchMock
      .mockResolvedValueOnce(answer(200, { success: true, conversation: { id: 9, name: 'h' } }))
      .mockResolvedValue(answer(200, { id: 9, name: 'h', forkStatus: null }));
    submitHandoff();

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("shows the server's text when it refuses the author with 400", async () => {
    const refusal = 'The source conversation\'s model opencode/x cannot write the handoff document. No conversation was created.';
    fetchMock.mockResolvedValueOnce(answer(400, { error: refusal, code: 'handoff-author-unavailable' }));
    submitHandoff();

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(toast.error).toHaveBeenCalledWith(refusal, { duration: 8000 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('usePriorityConversation on a removed handoff (PAN-7121)', () => {
  it('shows "Handoff failed:" with the reason and does not retry', async () => {
    fetchMock.mockResolvedValue(answer(410, { error: 'spawn failed', code: 'handoff-failed' }));
    const client = new QueryClient();
    const view = renderHook(() => usePriorityConversation('20261223-ab12'), { wrapper: wrapper(client) });

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(view.result.current.error?.message).toBe('Handoff failed: spawn failed');
  });

  it('still retries other failures', async () => {
    fetchMock.mockResolvedValue(answer(500, {}));
    const client = new QueryClient();
    renderHook(() => usePriorityConversation('somewhere'), { wrapper: wrapper(client) });

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
  });
});
