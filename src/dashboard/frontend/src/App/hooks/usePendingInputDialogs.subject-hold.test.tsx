/** PAN-8026 (D-6) — a mounted QuestionCard holds the popups of exactly the subjects that it answers. */
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { info: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }) }));

import { usePendingInputDialogs } from './usePendingInputDialogs';
import { NOTHING_SETTLED, useAgentPendingInputGate } from '../../lib/agentPendingInputGate';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useLoopPopupHold } from '../../lib/loop/loopPopupHold';
import { useDashboardStore } from '../../lib/store';

const AT = '2026-12-04T09:00:00.000Z';
const question = (toolUseId: string) => ({ toolUseId, askedAt: AT, questions: [{ question: 'Which way?', options: [{ label: 'Left' }] }] });
const asking = (id: string) => ({ id, issueId: 'PAN-1', status: 'running', pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: question(`tu-${id}`) });
const request = (requestId: string, agentId: string) => ({ requestId, agentId, toolName: 'Bash', description: 'Run a command', inputPreview: 'ls', createdAt: AT });
const planRow = { name: 'conv-plan', title: 'A', pendingProposedPlan: { toolUseId: 'plan-1', askedAt: AT, plan: 'Do the thing.' } };

function seed(agents: Array<{ id: string }>, requests: ReturnType<typeof request>[] = []) {
  useDashboardStore.setState({
    agentsById: Object.fromEntries(agents.map((agent) => [agent.id, agent])),
    channelPermissionRequestsById: Object.fromEntries(requests.map((r) => [r.requestId, r])),
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
}

let queryClient: QueryClient;
function renderDialogs(rows: unknown[] = []) {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(['conv-ask-user-question'], rows);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  return renderHook(() => usePendingInputDialogs(), { wrapper }).result;
}

beforeEach(() => {
  useAgentPendingInputGate.setState({ held: null });
  useAskUserQuestionUiStore.setState({ dismissedPlanSubjectIds: new Set(), dismissedSubjectIds: new Set(), reopenId: null });
  seed([]);
});

afterEach(() => useLoopPopupHold.setState({ held: {}, all: false }));

describe('usePendingInputDialogs with a question on a card (PAN-8026)', () => {
  it('opens no popup for the held subject, opens one for another, and opens again after the release', () => {
    seed([asking('agent-a')]);
    const release = useLoopPopupHold.getState().hold(['agent-a']);
    const result = renderDialogs();
    expect(result.current.currentAskUserQuestionSubject).toBeNull();

    act(() => seed([asking('agent-a'), asking('agent-b')]));
    expect(result.current.currentAskUserQuestionSubject?.id).toBe('agent-b');

    act(() => { seed([asking('agent-a')]); release(); });
    expect(result.current.currentAskUserQuestionSubject?.id).toBe('agent-a');
  });

  it('opens the window of a held plan only when it is asked for, and closing it goes back to the card', () => {
    useLoopPopupHold.getState().hold(['conv-plan']);
    const result = renderDialogs([planRow]);
    expect(result.current.currentPlanApprovalSubject).toBeNull();

    act(() => useAskUserQuestionUiStore.getState().requestReopen('conv-plan'));
    expect(result.current.currentPlanApprovalSubject?.id).toBe('conv-plan');

    act(() => result.current.handleDismissPlanApproval());
    expect(result.current.currentPlanApprovalSubject).toBeNull();
    // A dismissal would take the plan out of the Needs-you list, and its card with it.
    expect(useAskUserQuestionUiStore.getState().dismissedPlanSubjectIds.has('conv-plan')).toBe(false);
  });

  it('holds a permission request only when the card answers that request', () => {
    const agent = { id: 'agent-p', issueId: 'PAN-1', status: 'running' };
    useLoopPopupHold.getState().hold(['agent-p']);
    seed([agent], [request('req-1', 'agent-p')]);
    const result = renderDialogs();
    expect(result.current.currentChannelPermissionRequest).toBeNull();

    // Two requests of one agent, or an agent that is not known yet: the card has no buttons for them.
    act(() => seed([agent], [request('req-1', 'agent-p'), request('req-2', 'agent-p')]));
    expect(result.current.currentChannelPermissionRequest?.requestId).toBe('req-1');
    act(() => seed([], [request('req-1', 'agent-p')]));
    expect(result.current.currentChannelPermissionRequest?.requestId).toBe('req-1');

    // The card shows this agent's question, so its permission request still needs the popup.
    act(() => seed([asking('agent-p')], [request('req-1', 'agent-p')]));
    expect(result.current.currentAskUserQuestionSubject).toBeNull();
    expect(result.current.currentChannelPermissionRequest?.requestId).toBe('req-1');
  });

  it('opens no window while all are held, but the plan that the person asks for (PAN-8037)', () => {
    useLoopPopupHold.setState({ all: true });
    seed([asking('agent-a')], [request('req-1', 'agent-unknown')]);
    const result = renderDialogs([planRow]);
    expect(result.current.currentAskUserQuestionSubject).toBeNull();
    expect(result.current.currentChannelPermissionRequest).toBeNull();
    expect(result.current.currentPlanApprovalSubject).toBeNull();

    act(() => useAskUserQuestionUiStore.getState().requestReopen('conv-plan'));
    expect(result.current.currentPlanApprovalSubject?.id).toBe('conv-plan');
    act(() => result.current.handleDismissPlanApproval());
    expect(useAskUserQuestionUiStore.getState().dismissedPlanSubjectIds.has('conv-plan')).toBe(false);

    act(() => useLoopPopupHold.setState({ all: false }));
    expect(result.current.currentAskUserQuestionSubject?.id).toBe('agent-a');
    expect(result.current.currentChannelPermissionRequest?.requestId).toBe('req-1');
  });

  it('keeps the mark of an answer sent before the connection settled, and drops it once the question is gone', async () => {
    useAgentPendingInputGate.setState({ held: NOTHING_SETTLED });
    seed([asking('agent-a')]);
    renderDialogs();
    const answered = () => useAskUserQuestionUiStore.getState().answeredToolUseIds.has('tu-agent-a');
    act(() => useAskUserQuestionUiStore.getState().markAnswered('tu-agent-a'));
    // The poll of the conversations brings a new list, so the marks are looked at again.
    await act(async () => { queryClient.setQueryData(['conv-ask-user-question'], [{ name: 'conv-new', title: 'New' }]); await Promise.resolve(); });
    await waitFor(() => expect(answered()).toBe(true));

    act(() => useAgentPendingInputGate.setState({ held: null }));
    expect(answered()).toBe(true);
    act(() => seed([asking('agent-b')]));
    expect(answered()).toBe(false);
  });
});
