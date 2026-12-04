/**
 * PAN-6014 — with the permission modal gone, a conversation parked on a
 * terminal permission prompt must still not open its question or plan dialog:
 * those answers are keystrokes, and Enter would land on the permission menu.
 */
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { info: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }) }));

import { usePendingInputDialogs } from './usePendingInputDialogs';
import { useAgentPendingInputGate } from '../../lib/agentPendingInputGate';
import { useDashboardStore } from '../../lib/store';
import { usePermissionDismissals } from '../../lib/permissionDismissals';
import { terminalPermissionKey } from '../../lib/permissionPromptView';
import type { TerminalPendingPermission } from '../../lib/permissionPromptView';

const PERMISSION: TerminalPendingPermission = {
  signature: 'Bash command::ls::1:Yes|2:No',
  answerable: true,
  agentLabel: 'Main agent',
  agentKey: 'main',
  toolName: 'Bash',
  header: 'Bash command',
  clipped: false,
  inputPreview: null,
  detailLines: ['ls'],
  reason: null,
  options: [{ choice: 'allow-once', label: 'Yes' }, { choice: 'deny', label: 'No' }],
  since: '2026-12-04T10:00:00.000Z',
};

const QUESTION = {
  toolUseId: 'tu-1',
  askedAt: '2026-12-04T09:00:00.000Z',
  questions: [{ question: 'Which way?', header: 'Way', options: [{ label: 'Left' }, { label: 'Right' }], multiSelect: false }],
};

const PLAN = { toolUseId: 'plan-1', askedAt: '2026-12-04T09:00:00.000Z', plan: '# Plan' };

function renderDialogs(rows: unknown[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(['conv-ask-user-question'], rows);
  queryClient.setQueryData(['confirmations'], []);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  return renderHook(() => usePendingInputDialogs(), { wrapper });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  useAgentPendingInputGate.setState({ held: null });
  useDashboardStore.setState({ agentsById: {}, channelPermissionRequestsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  usePermissionDismissals.setState({ keys: new Set() });
});

function seedAgent(extra: Record<string, unknown>) {
  useDashboardStore.setState({
    agentsById: { 'planning-pan-1': { id: 'planning-pan-1', issueId: 'PAN-1', status: 'healthy', pendingProposedPlan: PLAN, ...extra } },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
}

describe('usePendingInputDialogs permission hold (PAN-6014)', () => {
  it('opens a conversation question when no permission prompt is up', () => {
    const { result } = renderDialogs([{ name: 'conv-a', title: 'A', pendingAskUserQuestion: QUESTION }]);
    expect(result.current.currentAskUserQuestionSubject?.id).toBe('conv-a');
  });

  it('holds back the question and plan of a conversation with a permission prompt up', () => {
    const { result } = renderDialogs([
      { name: 'conv-a', title: 'A', pendingAskUserQuestion: QUESTION, pendingProposedPlan: PLAN, pendingPermission: PERMISSION },
    ]);
    expect(result.current.currentAskUserQuestionSubject).toBeNull();
    expect(result.current.currentPlanApprovalSubject).toBeNull();
  });

  it("still opens another conversation's question", () => {
    const { result } = renderDialogs([
      { name: 'conv-a', title: 'A', pendingAskUserQuestion: QUESTION, pendingPermission: PERMISSION },
      { name: 'conv-b', title: 'B', pendingAskUserQuestion: { ...QUESTION, toolUseId: 'tu-2' } },
    ]);
    expect(result.current.currentAskUserQuestionSubject?.id).toBe('conv-b');
  });

  it('releases the hold when a hook-only (stale) entry is dismissed', () => {
    const stale = { ...PERMISSION, answerable: false, signature: null, options: [] };
    usePermissionDismissals.setState({ keys: new Set([terminalPermissionKey('conv-a', stale)]) });
    const { result } = renderDialogs([{ name: 'conv-a', title: 'A', pendingAskUserQuestion: QUESTION, pendingPermission: stale }]);
    expect(result.current.currentAskUserQuestionSubject?.id).toBe('conv-a');
  });

  it("holds back an agent's plan while its pane shows a tool permission prompt", () => {
    seedAgent({ hasPendingQuestion: true, pendingQuestionReason: 'tool_permission' });
    expect(renderDialogs([]).result.current.currentPlanApprovalSubject).toBeNull();
  });

  it("opens an agent's plan when no permission prompt is up", () => {
    seedAgent({});
    expect(renderDialogs([]).result.current.currentPlanApprovalSubject?.id).toBe('planning-pan-1');
  });
});
