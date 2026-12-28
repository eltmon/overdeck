/**
 * PAN-6143 (WI-6, D-6) — the Loop page's Queue column.
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react';
import type { NeedsYouItem } from '../../../lib/selectors/needsYou';
import type { PendingInputSubject } from '../../../lib/store';
import type { Decision } from '../../../lib/useDecisions';
import { useAskUserQuestionUiStore } from '../../../lib/askUserQuestionUiStore';
import { useAnswerDrafts } from '../../../lib/needsYou/answerDrafts';
import { postPlanAction } from '../../../lib/planAction';
import { respondToChannelPermission } from '../../../App/api';
import { DecisionAnswer, queueItemKind } from '../../needsYou/DecisionAnswer';
import { LoopQueueColumn, type LoopQueueColumnProps } from '../LoopQueueColumn';

vi.mock('../../../lib/planAction', () => ({ postPlanAction: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../../App/api', () => ({ respondToChannelPermission: vi.fn(async () => {}) }));
vi.mock('../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

function subject(over: Partial<PendingInputSubject> = {}): PendingInputSubject {
  return { agentId: 'agent-pan-1', source: 'agent', issueId: 'PAN-1', kinds: [], permissionRequestIds: [], since: '2026-12-05T10:00:00.000Z', ...over };
}

function item(over: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return { key: 'agent:agent-pan-1', kind: 'pending-input', title: 'Do the thing', ask: 'Waiting on you', issueId: 'PAN-1', since: '2026-12-05T10:00:00.000Z', open: vi.fn(), ...over };
}

const questionItem = (key = 'agent:agent-pan-1', since = '2026-12-05T10:00:00.000Z') => item({
  key,
  since,
  subject: subject({
    kinds: ['askUserQuestion'],
    pendingAskUserQuestion: { toolUseId: `tool-${key}`, askedAt: since, questions: [{ question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] },
  }),
});

const planItem = () => item({
  key: 'agent:agent-pan-2',
  issueId: 'PAN-2',
  subject: subject({ agentId: 'agent-pan-2', issueId: 'PAN-2', kinds: ['proposedPlan'], pendingProposedPlan: { toolUseId: 'plan-tool', askedAt: '2026-12-05T10:00:00.000Z', plan: '# Plan' } }),
});

const permissionItem = () => item({
  key: 'agent:agent-pan-3',
  issueId: 'PAN-3',
  subject: subject({ agentId: 'agent-pan-3', issueId: 'PAN-3', kinds: ['permission'], permissionRequestIds: ['req-1'], permissionSummary: 'Run a shell command', permissionCommand: 'rm -rf dist' }),
});

function render(ui: React.ReactElement) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  return rtlRender(ui, { wrapper });
}

function renderColumn(props: Partial<LoopQueueColumnProps> = {}) {
  const onSelect = vi.fn();
  const utils = render(
    <LoopQueueColumn items={[]} decisions={[] as Decision[]} focused selectedKey={null} onSelect={onSelect} pick={null} focusReplyNonce={null} approveNonce={null} sendNonce={null} {...props} />,
  );
  return { ...utils, onSelect };
}

beforeEach(() => {
  useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set(), resolvedPlanToolUseIds: new Set() });
  useAnswerDrafts.setState({ questions: {}, plans: {} });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('LoopQueueColumn', () => {
  it('never says that nothing waits while a project is missing, and names it (PAN-7255)', () => {
    renderColumn({ gaps: { waiting: [{ key: 'a', name: 'Alpha' }], failed: [], old: [], unreadable: [] } });
    expect(screen.getByTestId('loop-queue-gap')).toHaveTextContent('Not complete: still reading Alpha.');
    expect(screen.getByText('Nothing known is waiting on you')).toBeInTheDocument();
    expect(screen.queryByText('Nothing is waiting on you')).toBeNull();
    expect(screen.getByRole('heading', { name: /Queue/ })).toHaveTextContent('Queue–');
  });

  it('makes the name of a project that could not be checked a button (PAN-7746)', () => {
    renderColumn({ gaps: { waiting: [], failed: [], old: [], unreadable: [{ key: 'orca', name: 'orca' }] } });
    fireEvent.click(screen.getByRole('button', { name: 'orca' }));
    expect(window.location.pathname).toBe('/command-deck/orca');
    window.history.pushState({}, '', '/');
  });

  it('renders a question with its options and answer form', () => {
    renderColumn({ items: [questionItem()] });

    expect(screen.getByText('Question')).toBeTruthy();
    expect(screen.getByText('Which database?')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Postgres/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /SQLite/ })).toBeTruthy();
    expect(screen.getByPlaceholderText('Or type your own answer (R)')).toBeTruthy();
  });

  it('approves a plan with approve-manual for the subject agent and marks it resolved', async () => {
    renderColumn({ items: [planItem()] });

    fireEvent.click(screen.getByRole('button', { name: /Approve/ }));

    await waitFor(() => expect(postPlanAction).toHaveBeenCalledWith({ kind: 'agent', id: 'agent-pan-2', action: 'approve-manual' }));
    expect(useAskUserQuestionUiStore.getState().resolvedPlanToolUseIds.has('plan-tool')).toBe(true);
  });

  it('sends plan feedback as reject-feedback', async () => {
    renderColumn({ items: [planItem()] });

    fireEvent.change(screen.getByLabelText('Ask for changes'), { target: { value: 'Split item 3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(postPlanAction).toHaveBeenCalledWith({ kind: 'agent', id: 'agent-pan-2', action: 'reject-feedback', feedback: 'Split item 3' }));
  });

  it('opens the plan dialog through item.open from Read the plan', () => {
    const plan = planItem();
    renderColumn({ items: [plan] });
    fireEvent.click(screen.getByRole('button', { name: 'Read the plan' }));
    expect(plan.open).toHaveBeenCalled();
  });

  it('allows once and denies a single structured permission request', async () => {
    renderColumn({ items: [permissionItem()] });

    expect(screen.getByText('Run a shell command')).toBeTruthy();
    expect(screen.getByText('rm -rf dist')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Allow once/ }));
    await waitFor(() => expect(respondToChannelPermission).toHaveBeenCalledWith('agent-pan-3', 'req-1', 'allow'));
  });

  it('denies a permission request', async () => {
    renderColumn({ items: [permissionItem()] });
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(respondToChannelPermission).toHaveBeenCalledWith('agent-pan-3', 'req-1', 'deny'));
  });

  it('shows only Open for a Flywheel item and calls item.open', () => {
    const flywheel = item({ key: 'flywheel:abc', kind: 'flywheel', issueId: undefined, title: 'Flywheel', ask: 'Pick the next order book' });
    renderColumn({ items: [flywheel] });

    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Open↵']);
    fireEvent.click(screen.getByRole('button', { name: /Open/ }));
    expect(flywheel.open).toHaveBeenCalled();
  });

  it('keeps a terminal permission prompt Open only', () => {
    const pane = item({ subject: subject({ kinds: ['permission'], permissionRequestIds: [], permissionView: 'terminal' }) });
    renderColumn({ items: [pane] });
    expect(screen.queryByRole('button', { name: /Allow once/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Open/ })).toBeTruthy();
  });

  it('lists the oldest item first and items without since last', () => {
    renderColumn({
      items: [
        item({ key: 'a', since: undefined }),
        item({ key: 'b', since: '2026-12-05T10:05:00.000Z' }),
        item({ key: 'c', since: '2026-12-05T10:01:00.000Z' }),
      ],
    });
    expect(screen.getAllByTestId('loop-queue-row').map((el) => el.dataset.queueKey)).toEqual(['c', 'b', 'a']);
  });

  it('drops the issue-id prefix from the row title, since the kind line shows the id', () => {
    renderColumn({ items: [item({ title: 'PAN-1 — Do the thing' })] });
    expect(screen.getByText('Do the thing')).toBeTruthy();
    expect(screen.queryByText('PAN-1 — Do the thing')).toBeNull();
  });

  it('shows Nothing is waiting on you with no items', () => {
    renderColumn();
    expect(screen.getByText('Nothing is waiting on you')).toBeTruthy();
  });

  it('applies a digit pick only to the row it was addressed to', () => {
    const { rerender } = renderColumn({ items: [questionItem('a'), questionItem('b', '2026-12-05T10:01:00.000Z')], selectedKey: 'a' });
    rerender(
      <LoopQueueColumn items={[questionItem('a'), questionItem('b', '2026-12-05T10:01:00.000Z')]} decisions={[]} focused selectedKey="a" onSelect={vi.fn()} pick={{ key: 'a', optionIndex: 1, nonce: 1 }} focusReplyNonce={null} approveNonce={null} sendNonce={null} />,
    );
    const pressed = screen.getAllByRole('button', { name: /SQLite/ }).map((b) => b.getAttribute('aria-pressed'));
    expect(pressed).toEqual(['true', 'false']);
  });

  it('approves the plan row an approve command is addressed to', async () => {
    const plan = planItem();
    const { rerender } = renderColumn({ items: [plan], selectedKey: plan.key });
    rerender(
      <LoopQueueColumn items={[plan]} decisions={[]} focused selectedKey={plan.key} onSelect={vi.fn()} pick={null} focusReplyNonce={null} approveNonce={{ key: plan.key, nonce: 1 }} sendNonce={null} />,
    );
    await waitFor(() => expect(postPlanAction).toHaveBeenCalledWith({ kind: 'agent', id: 'agent-pan-2', action: 'approve-manual' }));
  });

  it('decision-answer-extract.ac2: keeps plan feedback across a remount after a refused send', async () => {
    vi.mocked(postPlanAction).mockRejectedValueOnce(new Error('offline'));
    const plan = planItem();
    const { unmount } = renderColumn({ items: [plan] });

    fireEvent.change(screen.getByLabelText('Ask for changes'), { target: { value: 'Split it' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    // The failed send leaves the row mounted here, but a remount (as the
    // plan drops out of and back into the live Needs-you list) must not
    // lose what the operator typed.
    unmount();

    renderColumn({ items: [plan] });
    expect(screen.getByLabelText('Ask for changes')).toHaveValue('Split it');
  });

  it('decision-answer-extract.ac3: drops the keycap hint only when keyHints is false', () => {
    const plan = planItem();
    const permission = permissionItem();
    const { container: defaultRender } = render(
      <DecisionAnswer item={plan} decisions={[]} error={undefined} onError={vi.fn()} />,
    );
    expect(defaultRender.querySelector('.keycap')?.textContent).toBe('A');

    const { container: noHints } = render(
      <>
        <DecisionAnswer item={plan} decisions={[]} error={undefined} onError={vi.fn()} keyHints={false} />
        <DecisionAnswer item={permission} decisions={[]} error={undefined} onError={vi.fn()} keyHints={false} />
      </>,
    );
    expect(noHints.querySelector('.keycap')).toBeNull();
  });

  it('DecisionAnswer (CodeRabbit): a second plan under the same strip key remounts with independent state', async () => {
    const planA = planItem();
    const { rerender } = render(<DecisionAnswer item={planA} decisions={[]} error={undefined} onError={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /Approve/ }));
    await waitFor(() => expect(postPlanAction).toHaveBeenCalledTimes(1));
    // A successful send never resets `sending` on its own component instance.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled());

    const planB = planItem();
    planB.subject = { ...planB.subject!, pendingProposedPlan: { toolUseId: 'plan-tool-b', askedAt: '2026-12-05T10:00:00.000Z', plan: '# Plan B' } };
    rerender(<DecisionAnswer item={planB} decisions={[]} error={undefined} onError={vi.fn()} />);

    expect(screen.getByRole('button', { name: /Approve/ })).not.toBeDisabled();
  });

  it('queueItemKind (CodeRabbit): a permission-blocked subject never resolves to question or plan', () => {
    const planBlocked = planItem();
    planBlocked.subject = { ...planBlocked.subject!, permissionView: 'terminal' };
    expect(queueItemKind(planBlocked)).toBe('open');

    const questionBlocked = questionItem();
    questionBlocked.subject = { ...questionBlocked.subject!, permissionView: 'terminal' };
    expect(queueItemKind(questionBlocked)).toBe('open');

    // A real, unblocked plan or question is unaffected.
    expect(queueItemKind(planItem())).toBe('plan');
    expect(queueItemKind(questionItem())).toBe('question');
  });
});
