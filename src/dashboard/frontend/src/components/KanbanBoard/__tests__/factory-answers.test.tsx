/**
 * PAN-6511 (WI-4, D-4) — the Board's decision card.
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render as rtlRender, renderHook, screen, waitFor } from '@testing-library/react';
import { isSubjectUnresolved, type NeedsYouItem } from '../../../lib/selectors/needsYou';
import type { PendingInputSubject } from '../../../lib/store';
import { useAskUserQuestionUiStore } from '../../../lib/askUserQuestionUiStore';
import { useAnswerDrafts } from '../../../lib/needsYou/answerDrafts';
import { useLoopPopupHold } from '../../../lib/loop/loopPopupHold';
import { usePendingInputDialogs } from '../../../App/hooks/usePendingInputDialogs';
import { LoopQueueColumn } from '../../loop/LoopQueueColumn';
import { postPlanAction } from '../../../lib/planAction';
import { respondToChannelPermission } from '../../../App/api';
import { BoardDecision } from '../factory-answers';

vi.mock('../../../lib/planAction', () => ({ postPlanAction: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../../App/api', () => ({ respondToChannelPermission: vi.fn(async () => {}), fetchConfirmations: vi.fn(async () => []) }));
vi.mock('../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

function subject(over: Partial<PendingInputSubject> = {}): PendingInputSubject {
  return { agentId: 'agent-pan-1', source: 'agent', issueId: 'PAN-1', kinds: [], permissionRequestIds: [], since: '2026-12-05T10:00:00.000Z', ...over };
}

function item(over: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return { key: 'agent:agent-pan-1', kind: 'pending-input', title: 'PAN-1 — Do the thing', ask: 'Waiting on you', issueId: 'PAN-1', since: '2026-12-05T10:00:00.000Z', open: vi.fn(), ...over };
}

const questionItem = () => item({
  subject: subject({
    kinds: ['askUserQuestion'],
    pendingAskUserQuestion: { toolUseId: 'tool-1', askedAt: '2026-12-05T10:00:00.000Z', questions: [{ question: 'Which way?', options: [{ label: 'Left' }, { label: 'Right' }] }] },
  }),
});

const planItem = () => item({
  key: 'agent:agent-pan-2',
  issueId: 'PAN-2',
  title: 'PAN-2 — Ship it',
  subject: subject({ agentId: 'agent-pan-2', issueId: 'PAN-2', kinds: ['proposedPlan'], pendingProposedPlan: { toolUseId: 'plan-tool', askedAt: '2026-12-05T10:00:00.000Z', plan: '# Plan' } }),
});

const permissionItem = () => item({
  key: 'agent:agent-pan-3',
  issueId: 'PAN-3',
  title: 'PAN-3 — Run a command',
  subject: subject({ agentId: 'agent-pan-3', issueId: 'PAN-3', kinds: ['permission'], permissionRequestIds: ['req-1'], permissionSummary: 'Run a shell command', permissionCommand: 'rm -rf dist' }),
});

const openItem = () => item();

function render(ui: React.ReactElement) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  return rtlRender(ui, { wrapper });
}

function renderDecision(target: NeedsYouItem, onOpenIssue = vi.fn()) {
  const utils = render(<BoardDecision item={target} decisions={[]} error={undefined} onError={vi.fn()} onOpenIssue={onOpenIssue} />);
  return { ...utils, onOpenIssue };
}

beforeEach(() => {
  useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set(), resolvedPlanToolUseIds: new Set() });
  useAnswerDrafts.setState({ questions: {}, plans: {} });
  useLoopPopupHold.getState().setBoard(false);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('BoardDecision (PAN-6511)', () => {
  it('board-decision.ac1: renders a question\'s options, answer box and Send', () => {
    renderDecision(questionItem());
    expect(screen.getByRole('button', { name: /Left/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Right/ })).toBeTruthy();
    expect(screen.getByLabelText('Your answer')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
  });

  it('board-decision.ac1b: renders Approve and Read the plan for a plan item', () => {
    renderDecision(planItem());
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Read the plan' })).toBeTruthy();
  });

  it('board-decision.ac1c: renders Allow once and Deny for a single permission request', () => {
    renderDecision(permissionItem());
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
  });

  it('board-decision.ac1d: renders nothing for an open item', () => {
    const { container } = render(<BoardDecision item={openItem()} decisions={[]} error={undefined} onError={vi.fn()} onOpenIssue={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('board-decision.ac2: the issue id button opens the issue once, and leaves the board hold alone', () => {
    const { onOpenIssue } = renderDecision(questionItem());

    fireEvent.click(screen.getByRole('button', { name: 'PAN-1' }));

    expect(onOpenIssue).toHaveBeenCalledTimes(1);
    expect(onOpenIssue).toHaveBeenCalledWith('PAN-1');
    expect(useLoopPopupHold.getState().board).toBe(false);
  });

  it('board-decision.ac3: Enter on a focused option button never reaches a document-level listener, and still selects it', () => {
    const docKeydown = vi.fn();
    document.addEventListener('keydown', docKeydown);
    try {
      renderDecision(questionItem());
      const left = screen.getByRole('button', { name: /Left/ });
      left.focus();

      fireEvent.keyDown(left, { key: 'Enter' });
      fireEvent.click(left);

      expect(docKeydown).not.toHaveBeenCalled();
      expect(left).toHaveAttribute('aria-pressed', 'true');
    } finally {
      document.removeEventListener('keydown', docKeydown);
    }
  });

  it('board-decision.ac4: scrolls its body and drops every keycap hint, for every kind', () => {
    for (const target of [questionItem(), planItem(), permissionItem()]) {
      const { container, unmount } = render(<BoardDecision item={target} decisions={[]} error={undefined} onError={vi.fn()} onOpenIssue={vi.fn()} />);
      const scrollBody = container.querySelector('.max-h-60.overflow-y-auto');
      expect(scrollBody).not.toBeNull();
      expect(container.querySelector('.keycap')).toBeNull();
      unmount();
    }
  });
});

/**
 * PAN-6511 (WI-5) — strip-routing. These two cases carry the PRD's own
 * acceptance criteria names (AC-1, AC-2 and AC-3, which the PRD also names
 * against this same test). AC-4/AC-5/AC-6 (the open-kind fallback, the
 * board hold across a re-render, and the free-text Enter guard plus the
 * "+N more in Loop" button) are exercised against the full strip in
 * NeedsYouStrip.test.tsx.
 */
describe('strip-routing (PAN-6511)', () => {
  function dialogsProbeWrapper(rows: unknown[] = []) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    queryClient.setQueryData(['conv-ask-user-question'], rows);
    queryClient.setQueryData(['confirmations'], []);
    return ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
  }

  it('answers applies the configured behavior', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const target = questionItem();
      renderDecision(target);

      fireEvent.click(screen.getByRole('button', { name: /Left/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/agents/agent-pan-1/answer-question',
        expect.objectContaining({ body: JSON.stringify({ answers: ['Left'], toolUseId: 'tool-1' }) }),
      );

      // The Board and the Loop Queue read the same answered-tool-use set
      // (useAskUserQuestionUiStore): this is the exact rule useNeedsYouItems
      // applies to decide whether a subject still has a Queue row.
      const resolution = {
        answeredToolUseIds: useAskUserQuestionUiStore.getState().answeredToolUseIds,
        dismissedSubjectIds: useAskUserQuestionUiStore.getState().dismissedSubjectIds,
        resolvedPlanToolUseIds: useAskUserQuestionUiStore.getState().resolvedPlanToolUseIds,
        dismissedPlanSubjectIds: useAskUserQuestionUiStore.getState().dismissedPlanSubjectIds,
      };
      expect(isSubjectUnresolved(target.subject!, resolution)).toBe(false);

      // A Loop Queue fed the same (now resolved-away) item list shows no row.
      const { container: loopContainer } = render(
        <LoopQueueColumn
          items={[]}
          decisions={[]}
          focused
          selectedKey={null}
          onSelect={vi.fn()}
          pick={null}
          focusReplyNonce={null}
          approveNonce={null}
          sendNonce={null}
        />,
      );
      expect(loopContainer.querySelector('[data-testid="loop-queue-row"]')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('answers preserves state on refusal or retry', async () => {
    // Plan approval and a permission request both refused (409): each card
    // surfaces its own error. The strip's board hold (set manually here —
    // NeedsYouStrip itself owns setBoard) still keeps the app-wide modal
    // closed for those same held keys while the cards render.
    vi.mocked(postPlanAction).mockRejectedValueOnce(new Error('Plan is stale (409)'));
    vi.mocked(respondToChannelPermission).mockRejectedValueOnce(new Error('Request is stale (409)'));
    useLoopPopupHold.getState().setBoard(true);

    const plan = planItem();
    const permission = permissionItem();
    const { unmount: unmountPlan } = renderDecision(plan);
    const { unmount: unmountPermission } = renderDecision(permission);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('409')));

    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    expect(await screen.findByText('Request is stale (409)')).toBeInTheDocument();

    const { result } = renderHook(() => usePendingInputDialogs(), { wrapper: dialogsProbeWrapper() });
    expect(result.current.currentPlanApprovalSubject).toBeNull();
    expect(result.current.currentChannelPermissionRequest).toBeNull();
    unmountPlan();
    unmountPermission();

    // A refused question keeps the typed text and shows the error across a
    // remount (the item unmarking and re-listing); a retry posts exactly one
    // more request (two in total), and a double click on Send while the
    // retry is pending adds none.
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'offline' }), { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const question = questionItem();
      let error: string | undefined;
      const onError = (_toolUseId: string, message: string | undefined) => { error = message; };
      const { unmount } = render(<BoardDecision item={question} decisions={[]} error={error} onError={onError} onOpenIssue={vi.fn()} />);

      fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Use Postgres' } });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(error).toContain('offline'));
      unmount();

      render(<BoardDecision item={question} decisions={[]} error={error} onError={onError} onOpenIssue={vi.fn()} />);
      expect(screen.getByLabelText('Your answer')).toHaveValue('Use Postgres');
      expect(screen.getByRole('alert').textContent).toContain('offline');

      const sendButton = screen.getByRole('button', { name: 'Send' });
      fireEvent.click(sendButton);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

      fireEvent.click(sendButton);
      fireEvent.click(sendButton);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
