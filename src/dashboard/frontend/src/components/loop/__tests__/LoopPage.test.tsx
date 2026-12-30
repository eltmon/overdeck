/**
 * PAN-6143 (WI-8, AC-2, AC-3) — the Loop page: three columns from store data,
 * focus and selection keys, Start, Approve, Enter, the project chip, the
 * narrow tab strip, FR-23 key gating and the popup hold.
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { DialogProvider } from '../../DialogProvider';
import { StartWaitDialogHost } from '../../StartWaitDialogHost';
import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore, type PendingInputSubject } from '../../../lib/store';
import type { NeedsYouItem } from '../../../lib/selectors/needsYou';
import { pickupStateAnswer } from '../../../test-utils/pickupStateAnswer';
import { installShortcutListener } from '../../../lib/shortcuts/registry';
import { useLoopPopupHold } from '../../../lib/loop/loopPopupHold';
import type { DerivedIssueState, Issue } from '../../../types';
import { LoopPage } from '../LoopPage';

let needsItems: NeedsYouItem[] = [];
vi.mock('../../../lib/selectors/needsYou', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/selectors/needsYou')>('../../../lib/selectors/needsYou');
  return { ...actual, useNeedsYouItems: () => needsItems };
});
vi.mock('../../../lib/useDecisions', () => ({ useDecisions: () => [] }));
vi.mock('../../../lib/selectors/projectOf', () => ({
  useProjectResolver: () => ({ issue: (id: string) => (id.startsWith('MIN-') ? 'myn' : 'overdeck'), conversation: () => undefined }),
}));
vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test-csrf' })),
}));
// happy-dom lays nothing out: each test sets the page width it needs.
let hostWidth = 1656;
vi.mock('../../frame/sidePanelFit', () => ({ useHostWidth: () => ({ hostRef: () => undefined, hostWidth, panelRef: { current: null } }) }));
vi.mock('../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));

function issue(identifier: string, over: Partial<Issue> = {}): Issue {
  return {
    id: identifier,
    identifier,
    title: `Title of ${identifier}`,
    status: 'Todo',
    priority: 3,
    labels: [],
    url: '',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  } as Issue;
}

function subject(agentId: string, issueId: string, over: Partial<PendingInputSubject> = {}): PendingInputSubject {
  return { agentId, source: 'agent', issueId, kinds: [], permissionRequestIds: [], since: '2026-12-05T10:00:00.000Z', ...over };
}

const planItem: NeedsYouItem = {
  key: 'agent:agent-pan-5',
  kind: 'pending-input',
  title: 'Title of PAN-5',
  ask: 'Approve the plan',
  issueId: 'PAN-5',
  projectKey: 'overdeck',
  since: '2026-12-05T09:00:00.000Z',
  open: vi.fn(),
  subject: subject('agent-pan-5', 'PAN-5', { kinds: ['proposedPlan'], pendingProposedPlan: { toolUseId: 'plan-5', askedAt: '2026-12-05T09:00:00.000Z', plan: '# Plan' } }),
};

const questionItem: NeedsYouItem = {
  key: 'agent:agent-pan-1',
  kind: 'pending-input',
  title: 'Title of PAN-1',
  ask: 'Which database?',
  issueId: 'PAN-1',
  projectKey: 'overdeck',
  since: '2026-12-05T10:00:00.000Z',
  open: vi.fn(),
  subject: subject('agent-pan-1', 'PAN-1', {
    kinds: ['askUserQuestion'],
    pendingAskUserQuestion: { toolUseId: 'tool-1', askedAt: '2026-12-05T10:00:00.000Z', questions: [{ question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] },
  }),
};

const derived: Record<string, DerivedIssueState> = {
  'PAN-4': {
    issueId: 'PAN-4',
    state: 'ready',
    pr: { url: 'https://github.com/eltmon/overdeck/pull/44', number: 44, reviewState: 'approved', checks: 'green', mergeable: true },
  },
  'MIN-7': {
    issueId: 'MIN-7',
    state: 'in-review',
    pr: { url: 'https://gitlab.com/myn/api/-/merge_requests/70', number: 70, reviewState: 'review-requested', checks: 'pending', mergeable: null },
  },
};

function seed() {
  useDashboardStore.setState({
    ...INITIAL_READ_MODEL_STATE,
    issuesRaw: [
      issue('PAN-1'),
      issue('PAN-2', { hasPlan: true }),
      issue('PAN-3'),
      issue('PAN-4'),
      issue('PAN-5'),
      issue('MIN-6', { hasPlan: true }),
      issue('MIN-7'),
    ],
    derivedIssueStateByIssueId: derived,
  } as never);
}

let uninstall: () => void = () => {};

function renderPage(props: { keyboardShortcutsDisabled?: boolean; project?: string | null; query?: string } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false }, mutations: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, createElement(DialogProvider, null, children, createElement(StartWaitDialogHost)));
  return render(<LoopPage {...props} />, { wrapper });
}

function key(k: string) {
  act(() => {
    fireEvent.keyDown(document.body, { key: k, code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : k });
  });
}

function rowsIn(column: number, testId: string): HTMLElement[] {
  return within(screen.getByTestId(`loop-col-${column}`)).queryAllByTestId(testId);
}

function fetchUrls(): string[] {
  return vi.mocked(fetch).mock.calls.map(([url]) => String(url));
}

beforeEach(() => {
  needsItems = [questionItem, planItem];
  seed();
  useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } } as never);
  window.history.pushState({}, '', '/loop');
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => (String(url).startsWith('/api/backlog/issue-state') ? pickupStateAnswer() : Response.json({ ok: true }))));
  hostWidth = 1656;
  uninstall = installShortcutListener();
});

afterEach(() => {
  uninstall();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.querySelectorAll('[data-test-modal]').forEach((el) => el.remove());
});

describe('LoopPage', () => {
  it('renders the three columns from store data and focuses the Queue when it has items', () => {
    renderPage();

    expect(rowsIn(0, 'loop-issue-row').map((el) => el.dataset.issue)).toEqual(expect.arrayContaining(['PAN-1', 'PAN-2', 'PAN-3', 'MIN-6']));
    expect(rowsIn(1, 'loop-queue-row').map((el) => el.dataset.queueKey)).toEqual(['agent:agent-pan-5', 'agent:agent-pan-1']);
    expect(rowsIn(2, 'loop-pr-row').map((el) => el.dataset.pr)).toEqual(['44', '70']);
    expect(screen.getByTestId('loop-col-1').dataset.focused).toBe('true');
    expect(screen.getByTestId('loop-col-0').dataset.focused).toBe('false');
  });

  it.each([['stuck', 'the agent got stuck'], ['api-error', 'the agent cannot go on']] as const)('a row says after its word that %s (PAN-8028)', (attention, reason) => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { ...derived, 'PAN-3': { issueId: 'PAN-3', state: 'working', agentLive: true, attention } } } as never);
    renderPage();
    const row = rowsIn(0, 'loop-issue-row').find((el) => el.dataset.issue === 'PAN-3')!;
    expect(row).toHaveTextContent(`·Building${reason}Title of PAN-3`);
    expect(screen.getAllByText(reason)).toHaveLength(1);
  });

  it('focuses Issues when the Queue is empty', () => {
    needsItems = [];
    renderPage();
    expect(screen.getByTestId('loop-col-0').dataset.focused).toBe('true');
  });

  it('moves the focused column with ArrowLeft and the selected row with J', () => {
    renderPage();

    key('ArrowLeft');
    expect(screen.getByTestId('loop-col-0').dataset.focused).toBe('true');
    key('J');
    const rows = rowsIn(0, 'loop-issue-row');
    expect(rows[1].getAttribute('aria-selected')).toBe('true');
    expect(rows[0].getAttribute('aria-selected')).toBe('false');
  });

  it('starts a selected Todo row with S', async () => {
    renderPage();
    key('ArrowLeft');
    const rows = rowsIn(0, 'loop-issue-row');
    const todoIndex = rows.findIndex((el) => el.dataset.group === 'todo');
    for (let i = 0; i < todoIndex; i++) key('J');
    const target = rowsIn(0, 'loop-issue-row')[todoIndex].dataset.issue;

    key('S');

    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/agents', expect.objectContaining({ body: JSON.stringify({ issueId: target }) })));
  });

  it('S does nothing on an epic (PAN-8078)', () => {
    useDashboardStore.setState({ issuesRaw: [issue('PAN-2', { hasPlan: true, labels: ['epic'] })] } as never);
    renderPage();
    key('ArrowLeft');
    expect(rowsIn(0, 'loop-issue-row').map((el) => el.dataset.group)).toEqual(['todo']);
    key('S');
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByText('Starting…')).toBeNull();
  });

  it('asks once before S starts an issue that the server knows as objected to (PAN-8078)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => (String(url).startsWith('/api/backlog/issue-state') ? pickupStateAnswer({}, { objection: true }) : Response.json({}))));
    renderPage();
    key('ArrowLeft');
    const todoIndex = rowsIn(0, 'loop-issue-row').findIndex((el) => el.dataset.group === 'todo');
    for (let i = 0; i < todoIndex; i++) key('J');
    key('S');

    const question = await screen.findByRole('alertdialog');
    expect(question).toHaveTextContent('The planner objected to it and waits for your decision.');
    expect(fetchUrls()).not.toContain('/api/agents');
    fireEvent.click(within(question).getByRole('button', { name: 'Start anyway' }));
    await waitFor(() => expect(fetchUrls().filter((url) => url === '/api/agents')).toHaveLength(1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('approves the selected plan with A', async () => {
    renderPage();

    key('A');

    await waitFor(() => expect(fetchUrls()).toContain('/api/agents/agent-pan-5/plan-action'));
    const [, init] = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/plan-action')) as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ action: 'approve-manual' });
  });

  it('opens the selected PR row\'s issue with Enter, in the drawer over the page (PAN-8027)', () => {
    const unregister = registerDrawerHost();
    const path = window.location.pathname;
    renderPage();

    key('ArrowRight');
    expect(screen.getByTestId('loop-col-2').dataset.focused).toBe('true');
    key('Enter');

    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-4');
    expect(window.location.pathname).toBe(path);
    act(() => useDashboardStore.getState().closeIssue());
    unregister();
  });

  // PAN-6510: Work owns the project and search filters; Loop only reads them.
  it('filters every column by the shared project and renders no project select', () => {
    renderPage({ project: 'myn' });

    expect(rowsIn(0, 'loop-issue-row').map((el) => el.dataset.issue).sort()).toEqual(['MIN-6', 'MIN-7']);
    expect(rowsIn(1, 'loop-queue-row')).toHaveLength(0);
    expect(rowsIn(2, 'loop-pr-row').map((el) => el.dataset.pr)).toEqual(['70']);
    expect(screen.queryByTestId('loop-project-chip')).toBeNull();
  });

  it('counts only the shared project\'s rows in each column', () => {
    hostWidth = 480;
    renderPage({ project: 'myn' });

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Issues2', 'Queue0', 'PRs1']);
  });

  it('filters every column and its count by the shared query', () => {
    hostWidth = 480;
    renderPage({ query: ' pan-1 ' });

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Issues1', 'Queue1', 'PRs0']);
    fireEvent.click(screen.getByRole('tab', { name: /Queue/ }));
    expect(rowsIn(1, 'loop-queue-row')).toHaveLength(1);
  });

  it('shows a tab strip and one column when the page is 959 px wide', () => {
    hostWidth = 959;
    renderPage();

    expect(screen.getByRole('tablist', { name: 'Loop columns' })).toBeTruthy();
    expect(document.querySelectorAll('[data-testid^="loop-col-"]')).toHaveLength(1);
    fireEvent.click(screen.getByRole('tab', { name: /PRs/ }));
    expect(screen.getByTestId('loop-col-2')).toBeTruthy();
  });

  it.each([960, 0])('shows three columns and no tab strip at a page width of %i px (0: not measured yet)', (width) => {
    hostWidth = width;
    renderPage();

    expect(screen.queryByRole('tablist', { name: 'Loop columns' })).toBeNull();
    expect(document.querySelectorAll('[data-testid^="loop-col-"]')).toHaveLength(3);
  });

  it('sends nothing for S while keyboard shortcuts are disabled', async () => {
    renderPage({ keyboardShortcutsDisabled: true });
    key('ArrowLeft');
    expect(screen.getByTestId('loop-col-1').dataset.focused).toBe('true');
    key('S');
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends nothing for S while a modal dialog is open', async () => {
    needsItems = [];
    renderPage();
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('data-test-modal', '');
    document.body.appendChild(modal);

    key('J');
    key('S');
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('holds the popups while in view, releases them under an issue drawer, and on unmount', () => {
    const { unmount } = renderPage();
    expect(useLoopPopupHold.getState().active).toBe(true);

    // A click on an issue opens the drawer over the still-mounted page.
    act(() => useDashboardStore.setState({ drawer: { issueId: 'PAN-1', tab: 'conversation' } } as never));
    expect(useLoopPopupHold.getState().active).toBe(false);

    act(() => useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } } as never));
    expect(useLoopPopupHold.getState().active).toBe(true);

    unmount();
    expect(useLoopPopupHold.getState().active).toBe(false);
  });

  it('starts nothing with S when the backlog filter hides the selected row', async () => {
    needsItems = [];
    renderPage();
    const backlogRow = rowsIn(0, 'loop-issue-row').find((el) => el.dataset.group === 'backlog')!;
    fireEvent.mouseDown(backlogRow);
    expect(backlogRow.getAttribute('aria-selected')).toBe('true');

    fireEvent.change(screen.getByLabelText('Filter the backlog'), { target: { value: 'no such issue' } });
    expect(rowsIn(0, 'loop-issue-row').some((el) => el.dataset.issue === backlogRow.dataset.issue)).toBe(false);
    key('S');

    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
  });
});
