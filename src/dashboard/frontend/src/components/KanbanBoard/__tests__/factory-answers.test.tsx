/**
 * PAN-6511 (WI-4, D-4) — the Board's decision card.
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render as rtlRender, screen } from '@testing-library/react';
import type { NeedsYouItem } from '../../../lib/selectors/needsYou';
import type { PendingInputSubject } from '../../../lib/store';
import { useAskUserQuestionUiStore } from '../../../lib/askUserQuestionUiStore';
import { useAnswerDrafts } from '../../../lib/needsYou/answerDrafts';
import { useLoopPopupHold } from '../../../lib/loop/loopPopupHold';
import { BoardDecision } from '../factory-answers';

vi.mock('../../../lib/planAction', () => ({ postPlanAction: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../../App/api', () => ({ respondToChannelPermission: vi.fn(async () => {}) }));
vi.mock('../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));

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
