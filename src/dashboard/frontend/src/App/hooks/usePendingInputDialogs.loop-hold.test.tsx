/**
 * PAN-6143 (FR-21) — while the Loop page holds the answer popups (URL /loop),
 * a reopen request from a toast or notification goes to the subject first,
 * which leaves /loop and releases the hold, so the dialog can open.
 */
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { info: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }) }));

import { usePendingInputDialogs } from './usePendingInputDialogs';
import { useAgentPendingInputGate } from '../../lib/agentPendingInputGate';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useLoopPopupHold } from '../../lib/loop/loopPopupHold';
import { useDashboardStore } from '../../lib/store';

const QUESTION = {
  toolUseId: 'tu-1',
  askedAt: '2026-12-04T09:00:00.000Z',
  questions: [{ question: 'Which way?', options: [{ label: 'Left' }, { label: 'Right' }] }],
};

function renderDialogs(rows: unknown[] = []) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(['conv-ask-user-question'], rows);
  queryClient.setQueryData(['confirmations'], []);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  return renderHook(() => usePendingInputDialogs(), { wrapper });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/loop');
  useAgentPendingInputGate.setState({ held: null });
  useDashboardStore.setState({
    agentsById: { 'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: QUESTION } },
    channelPermissionRequestsById: {},
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
});

afterEach(() => {
  useLoopPopupHold.getState().setActive(false);
  window.history.replaceState(null, '', '/');
});

describe('usePendingInputDialogs with the Loop popup hold (PAN-6143)', () => {
  it('opens the agent subject when a reopen arrives while the hold is active', () => {
    useLoopPopupHold.getState().setActive(true);
    renderDialogs();

    act(() => useAskUserQuestionUiStore.getState().requestReopen('agent-pan-1'));

    expect(window.location.pathname).toBe('/issues/PAN-1');
  });

  it('opens a conversation subject when a reopen arrives while the hold is active', () => {
    useLoopPopupHold.getState().setActive(true);
    renderDialogs([{ name: 'conv-a', title: 'A', pendingAskUserQuestion: QUESTION }]);

    act(() => useAskUserQuestionUiStore.getState().requestReopen('conv-a'));

    expect(window.location.pathname).toBe('/conv/conv-a');
  });

  it('stays on the page when no hold is active', () => {
    renderDialogs();

    act(() => useAskUserQuestionUiStore.getState().requestReopen('agent-pan-1'));

    expect(window.location.pathname).toBe('/loop');
  });
});
