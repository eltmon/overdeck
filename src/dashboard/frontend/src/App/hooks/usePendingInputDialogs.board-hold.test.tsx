/**
 * PAN-6511 (D-3) — while the Board strip holds the popups of answerable
 * subjects (`useLoopPopupHold().board`), the app-wide AskUserQuestion, plan
 * approval and channel permission modals stay closed for subjects the Board
 * can answer inline. A reopen request still routes to the subject first.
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

const PLAN = { toolUseId: 'plan-1', askedAt: '2026-12-04T09:00:00.000Z', plan: 'Do the thing.' };

function permissionRequest(requestId: string, agentId: string, createdAt: string) {
  return { requestId, agentId, toolName: 'Bash', description: 'Run a command', inputPreview: 'ls', createdAt };
}

function renderDialogs(rows: unknown[] = []) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(['conv-ask-user-question'], rows);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  return renderHook(() => usePendingInputDialogs(), { wrapper });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/board');
  useAgentPendingInputGate.setState({ held: null });
  useDashboardStore.setState({
    agentsById: { 'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: QUESTION } },
    channelPermissionRequestsById: {},
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
});

afterEach(() => {
  useLoopPopupHold.getState().setBoard(false);
  window.history.replaceState(null, '', '/');
});

describe('usePendingInputDialogs with the Board popup hold (PAN-6511)', () => {
  it('ac1: hides a question subject and a conversation plan subject while board is held, and shows both once released', () => {
    useLoopPopupHold.getState().setBoard(true);
    const { result, rerender } = renderDialogs([{ name: 'conv-a', title: 'A', pendingProposedPlan: PLAN }]);

    expect(result.current.currentAskUserQuestionSubject).toBeNull();
    expect(result.current.currentPlanApprovalSubject).toBeNull();

    act(() => useLoopPopupHold.getState().setBoard(false));
    rerender();

    expect(result.current.currentAskUserQuestionSubject).not.toBeNull();
    expect(result.current.currentPlanApprovalSubject).not.toBeNull();
  });

  it('ac2: drops a lone channel permission request while board is held, but keeps the first of two', () => {
    useLoopPopupHold.getState().setBoard(true);
    useDashboardStore.setState({
      agentsById: { 'agent-solo': { id: 'agent-solo', issueId: 'PAN-2', status: 'running' } },
      channelPermissionRequestsById: {
        'req-1': permissionRequest('req-1', 'agent-solo', '2026-12-04T09:00:00.000Z'),
      },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const { result } = renderDialogs();
    expect(result.current.currentChannelPermissionRequest).toBeNull();

    useDashboardStore.setState({
      agentsById: { 'agent-pair': { id: 'agent-pair', issueId: 'PAN-3', status: 'running' } },
      channelPermissionRequestsById: {
        'req-2': permissionRequest('req-2', 'agent-pair', '2026-12-04T09:00:00.000Z'),
        'req-3': permissionRequest('req-3', 'agent-pair', '2026-12-04T09:01:00.000Z'),
      },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const { result: pairResult } = renderDialogs();
    expect(pairResult.current.currentChannelPermissionRequest?.requestId).toBe('req-2');
  });

  it('ac2b: keeps a lone channel permission request modal-visible when its agent has no agentsById row yet', () => {
    // A narrow window after a dashboard restart: the request's file-backed
    // route accepted it before the agent's own `agent.created` row arrived,
    // so the Board builds no card for it yet (CodeRabbit #4908912012).
    useLoopPopupHold.getState().setBoard(true);
    useDashboardStore.setState({
      agentsById: {},
      channelPermissionRequestsById: {
        'req-1': permissionRequest('req-1', 'agent-not-yet-known', '2026-12-04T09:00:00.000Z'),
      },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const { result } = renderDialogs();
    expect(result.current.currentChannelPermissionRequest?.requestId).toBe('req-1');
  });

  it('ac3: never opens a question popup for a single render, even as a second question arrives', () => {
    useLoopPopupHold.getState().setBoard(true);
    const recorded: unknown[] = [];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    queryClient.setQueryData(['conv-ask-user-question'], []);
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    renderHook(() => {
      const dialogs = usePendingInputDialogs();
      recorded.push(dialogs.currentAskUserQuestionSubject);
      return dialogs;
    }, { wrapper });

    act(() => {
      useDashboardStore.setState({
        agentsById: {
          'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: QUESTION },
          'agent-pan-2': { id: 'agent-pan-2', issueId: 'PAN-2', status: 'running', pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: QUESTION },
        },
      } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    });

    expect(recorded.length).toBeGreaterThan(1);
    expect(recorded.every((value) => value === null)).toBe(true);
  });

  it('ac4: a reopen for an agent question navigates to its issue first', () => {
    useLoopPopupHold.getState().setBoard(true);
    renderDialogs();

    act(() => useAskUserQuestionUiStore.getState().requestReopen('agent-pan-1'));

    expect(window.location.pathname).toBe('/issues/PAN-1');
  });

  it('a reopen for a question of a conversation opens the conversation', () => {
    useLoopPopupHold.getState().setBoard(true);
    renderDialogs([{ name: 'conv-a', title: 'A', pendingAskUserQuestion: QUESTION }]);

    act(() => useAskUserQuestionUiStore.getState().requestReopen('conv-a'));

    expect(window.location.pathname).toBe('/conv/conv-a');
  });
});
