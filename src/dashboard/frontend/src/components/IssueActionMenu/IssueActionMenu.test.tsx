import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../DialogProvider';
import { StartWaitDialogHost } from '../StartWaitDialogHost';
import { pickupStateAnswer } from '../../test-utils/pickupStateAnswer';
import { ISSUE_ACTIONS } from '../../lib/issueActions';
import { useDashboardStore } from '../../lib/store';
import { useMenuOpen } from '../../lib/menuOpenState';
import { OFFLINE_ACTION_REASON, useConnectionState } from '../../lib/connectionState';
import type { Agent, Issue } from '../../types';
import { IssueTopBand } from '../issue-view/IssueTopBand';
import { IssueActionMenu } from './IssueActionMenu';
import { useIssueActions } from './useIssueActions';

vi.mock('../PanOpenInPicker', () => ({
  PanOpenInPicker: ({ openInCwd }: { openInCwd: string | null }) => <div data-testid="pan-open-picker">Open {openInCwd ?? ''}</div>,
}));

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'issue-pan-1',
    identifier: 'PAN-1',
    title: 'Test issue',
    status: 'Todo',
    priority: 2,
    labels: [],
    url: 'https://example.test/PAN-1',
    createdAt: '2026-05-23T00:00:00.000Z',
    updatedAt: '2026-05-23T00:00:00.000Z',
    project: { id: 'pan', name: 'Overdeck', color: '#fff' },
    ...overrides,
  };
}

function agent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 'agent-pan-1',
    issueId: 'PAN-1',
    runtime: 'claude-code',
    model: 'claude-opus-4-7',
    status: 'stopped',
    startedAt: '2026-05-23T00:00:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
    role: 'work',
    ...overrides,
  };
}

function renderMenu(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>{ui}<StartWaitDialogHost /></DialogProvider>
    </QueryClientProvider>,
  );
}

function mockStore({ currentIssue = issue(), currentAgent, derived = {} as Record<string, unknown>, panes = {} as Record<string, unknown> }: {
  currentIssue?: Issue;
  currentAgent?: Agent;
  derived?: Record<string, unknown>;
  panes?: Record<string, unknown>;
} = {}) {
  useDashboardStore.setState({
    issuesRaw: [currentIssue],
    agentsById: currentAgent ? { [currentAgent.id]: currentAgent } : {},
    derivedIssueStateByIssueId: derived,
    backendPanesById: panes,
    drawer: { issueId: null, tab: 'overview' },
  } as Parameters<typeof useDashboardStore.setState>[0]);
}

/** `marks`: what the server says about the issue, for example `parked`. */
function mockFetch(marks: Record<string, unknown> = {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/dashboard/session')) {
      return Response.json({ csrfToken: 'test-csrf-token' });
    }
    if (url.startsWith('/api/backlog/issue-state')) return pickupStateAnswer({}, marks);
    if (url.includes('/planning-state')) {
      return Response.json({ hasPlan: false, hasTasks: false, tasksCount: 0, planningComplete: false });
    }
    if (url.includes('/api/workspaces/')) {
      return Response.json({ exists: true, issueId: 'PAN-1', path: '/tmp/pan-1' });
    }
    if (url.includes('/has-session')) {
      return Response.json({ lifecycle: { canResumeSession: false } });
    }
    return Response.json({ success: true });
  });
}

describe('IssueActionMenu', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch());
    mockStore();
  });

  afterEach(() => {
    cleanup();
    useMenuOpen.setState({ openMenuKey: null });
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false });
  });

  it('renders inline ghost buttons for the primary set', () => {
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="inline" />);

    expect(screen.getByTestId('issue-action-plan')).toHaveTextContent('Plan');
    expect(screen.getByTestId('issue-action-startAgent')).toHaveTextContent('Start work');
  });

  it('enables Close out as the primary action once the PR has merged', async () => {
    mockStore({
      currentIssue: issue({ status: 'In Progress', state: 'in_progress' }),
      derived: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'merged',
          pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
        },
      },
    });

    renderMenu(<IssueActionMenu issueId="PAN-1" mode="primary-strip" />);

    const closeOut = await screen.findByTestId('issue-action-closeOut');
    expect(closeOut).toBeEnabled();
    expect(closeOut).toHaveTextContent('Close out');
    expect(screen.queryByTestId('issue-action-plan')).not.toBeInTheDocument();
  });

  it('renders overflow-only as a single trigger with the action dropdown', () => {
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);

    expect(screen.getByTestId('issue-action-overflow-button')).toBeInTheDocument();
    expect(screen.queryByTestId('issue-action-plan')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));

    expect(screen.getByTestId('issue-action-overflow-menu')).toBeInTheDocument();
    // Phase-primary actions render both in the "For this phase" section and
    // their group section — at least one Plan row must be present.
    expect(screen.getAllByTestId('issue-action-plan').length).toBeGreaterThan(0);
    expect(screen.getAllByTestId('issue-action-plan')[0]).toHaveTextContent('Plan');
  });

  it('makes no action requests while a closed overflow-only menu is a shell (PAN-6446)', async () => {
    const fetchMock = mockFetch();
    vi.stubGlobal('fetch', fetchMock);
    mockStore({ currentAgent: agent({ status: 'stopped' }) });
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);

    const button = screen.getByTestId('issue-action-overflow-button');
    expect(button).toHaveAccessibleName('Issue actions');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls.filter((url) => url.includes('/has-session') || url.includes('/api/orders'))).toEqual([]);

    fireEvent.click(button);

    const loaded = screen.getByTestId('issue-action-overflow-button');
    expect(loaded).toHaveAccessibleName('Issue actions');
    expect(loaded).toHaveAttribute('aria-expanded', 'true');
    expect(loaded).not.toHaveTextContent('more');
    expect(screen.getByTestId('issue-action-overflow-menu')).toBeInTheDocument();
    expect(screen.getAllByTestId('issue-action-plan').length).toBeGreaterThan(0);
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/has-session'))).toBe(true));
  });

  it('opens an overflow-only menu from openSignal without a click (PAN-6446)', () => {
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" openSignal={1} />);

    expect(screen.getByTestId('issue-action-overflow-menu')).toBeInTheDocument();
    expect(screen.getByTestId('issue-action-overflow-button')).toHaveAccessibleName('Issue actions');
  });

  it('renders only the enabled agent controls when agentScopeOnly is enabled', () => {
    mockStore({ currentIssue: issue({ hasPlan: true, workspacePath: '/tmp/pan-1' }), currentAgent: agent({ status: 'running', paused: true }) });

    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" agentScopeOnly />);
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));

    const menu = screen.getByTestId('issue-action-overflow-menu');
    // A paused, running agent: talk to it, stop it, or let it continue.
    for (const label of ['Message agent', 'Stop agent', 'Let agent continue']) {
      expect(within(menu).getByText(label)).toBeInTheDocument();
    }
    // PAN-4198 (FR-1): gated entries are omitted, not shown disabled. Pause is
    // meaningless on an already-paused agent; Recover and Resume need a stopped one.
    for (const label of ['Pause agent', 'Recover agent', 'Resume']) {
      expect(within(menu).queryByText(label), label).not.toBeInTheDocument();
    }
    expect(screen.queryByTestId('issue-action-switchModel')).not.toBeInTheDocument();
    for (const key of ['plan', 'closeOut', 'destroyWorkspace', 'reopen', 'syncMain', 'open', 'viewPr', 'resetIssue', 'cancel']) {
      expect(within(menu).queryByTestId(`issue-action-${key}`), key).not.toBeInTheDocument();
    }
  });

  it('still reaches the contextual Recover and Resume entries for a stopped agent (NFR-2)', () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/has-session')) return Response.json({ lifecycle: { canResumeSession: true } });
      if (url.includes('/api/workspaces/')) return Response.json({ exists: true, issueId: 'PAN-1', path: '/tmp/pan-1' });
      return Response.json({ success: true });
    }));
    mockStore({
      currentIssue: issue({ status: 'In Progress', hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1' }),
      currentAgent: agent({ status: 'stopped', lifecycle: { canResumeSession: true } } as Partial<Agent>),
      derived: { 'PAN-1': { issueId: 'PAN-1', state: 'working' } },
    });

    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" agentScopeOnly />);
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));

    const menu = screen.getByTestId('issue-action-overflow-menu');
    // recoverAgent is `placement: 'contextual'`, so this proves D5: the
    // agent-scope allowlist ignores placement.
    expect(within(menu).getByText('Recover agent')).toBeInTheDocument();
    expect(within(menu).getByText('Resume')).toBeInTheDocument();
    expect(within(menu).queryByText('Stop agent')).not.toBeInTheDocument();
  });

  it('renders primary-strip primaries with a labelled grouped overflow', () => {
    mockStore({ currentIssue: issue({ hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1' }), currentAgent: agent() });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/planning-state')) return Response.json({ hasPlan: true, hasTasks: true, tasksCount: 2, planningComplete: true });
      if (url.includes('/api/workspaces/')) return Response.json({ exists: true, issueId: 'PAN-1', path: '/tmp/pan-1' });
      if (url.includes('/has-session')) return Response.json({ lifecycle: { canResumeSession: false } });
      return Response.json({ success: true });
    }));

    renderMenu(<IssueActionMenu issueId="PAN-1" mode="primary-strip" />);

    expect(screen.getByTestId('issue-action-startAgent')).toHaveTextContent('Start work');
    const overflowButton = screen.getByTestId('issue-action-overflow-button');
    expect(overflowButton).toHaveTextContent(/^\d+ more$/);
    fireEvent.click(overflowButton);
    expect(screen.getByTestId('issue-action-overflow-menu')).toBeInTheDocument();
    expect(document.querySelector('[data-issue-action-section="inspect"]')).toBeInTheDocument();
    expect(screen.getByTestId('issue-action-tasks')).toHaveTextContent('Show plan and tasks');
    // The overflow is the full menu: the phase section also shows the primary.
    expect(within(screen.getByTestId('issue-action-overflow-menu')).getAllByTestId('issue-action-startAgent').length).toBeGreaterThan(0);
  });

  it('opens a primary-strip submenu without invoking the parent action', () => {
    const fetchMock = mockFetch();
    vi.stubGlobal('fetch', fetchMock);
    mockStore({
      currentIssue: issue({ status: 'In Progress', hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1' }),
      currentAgent: agent({ status: 'stopped' }),
      // PAN-4198: Request review is gated on the work state with no PR yet.
      derived: { 'PAN-1': { issueId: 'PAN-1', state: 'working' } },
    });
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="primary-strip" pinRight={['requestReview']} />);

    const trigger = screen.getByTestId('issue-action-requestReview');
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(trigger);

    const submenu = screen.getByTestId('issue-action-submenu-requestReview');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(within(submenu).getAllByRole('menuitem')).toHaveLength(3);
    expect(within(submenu).getByText('Full — 4-reviewer convoy')).toBeInTheDocument();
    expect(within(submenu).getByText('Quick — single pass (default)')).toBeInTheDocument();
    expect(within(submenu).getByText('None — skip AI review')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/review/PAN-1/trigger', expect.anything());
  });

  it('opens the epic page of an epic, and offers it for no other issue (PAN-7139)', () => {
    mockStore({ currentIssue: issue({ labels: ['epic'] }) });
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    fireEvent.click(within(screen.getByTestId('issue-action-overflow-menu')).getByText('Open epic page'));
    expect(window.location.pathname).toBe('/epics/PAN-1');
    window.history.replaceState(null, '', '/');
    cleanup();

    useMenuOpen.setState({ openMenuKey: null });
    mockStore();
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    expect(screen.queryByText('Open epic page')).toBeNull();
  });

  describe('Add to order book on an epic (PAN-6398)', () => {
    const books = [{ id: '2026-12-01-book', name: 'Winter book', status: 'draft', items: [] }];
    function orderFetch() {
      const base = mockFetch();
      return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/orders') return Response.json({ books });
        if (url === '/api/orders/from-epic') {
          return Response.json({
            epic: 'PAN-1', epicTitle: 'Epic', hasChildren: true,
            target: { kind: 'existing', bookId: '2026-12-01-book', name: 'Winter book' },
            items: [{ issue: 'PAN-2', title: null, position: 1, order: 1, prereqs: [] }],
            external: [], skipped: [], laneAConcurrency: 1, written: false, bookId: '2026-12-01-book',
          });
        }
        return base(input);
      });
    }
    const itemPosts = (fetchMock: ReturnType<typeof orderFetch>) => fetchMock.mock.calls
      .filter(([input, init]) => String(input).endsWith('/items') && (init as RequestInit | undefined)?.method === 'POST');

    it('opens the preview for an issue labelled epic and posts no item', async () => {
      const fetchMock = orderFetch();
      vi.stubGlobal('fetch', fetchMock);
      mockStore({ currentIssue: issue({ labels: ['epic'] }) });
      renderMenu(<IssueActionMenu issueId="PAN-1" mode="primary-strip" pinRight={['addToOrderBook']} />);

      await waitFor(() => expect(screen.getByTestId('issue-action-addToOrderBook')).toBeEnabled());
      fireEvent.click(screen.getByTestId('issue-action-addToOrderBook'));
      fireEvent.click(await screen.findByTestId('issue-action-addToOrderBook-option-2026-12-01-book'));

      expect(await screen.findByRole('button', { name: 'Add 1 issues to Winter book' })).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledWith('/api/orders/from-epic', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ epic: 'PAN-1', bookId: '2026-12-01-book', dryRun: true }),
      }));
      expect(itemPosts(fetchMock)).toEqual([]);
    });

    it('still posts the item directly for an issue that is not an epic', async () => {
      const fetchMock = orderFetch();
      vi.stubGlobal('fetch', fetchMock);
      renderMenu(<IssueActionMenu issueId="PAN-1" mode="primary-strip" pinRight={['addToOrderBook']} />);

      await waitFor(() => expect(screen.getByTestId('issue-action-addToOrderBook')).toBeEnabled());
      fireEvent.click(screen.getByTestId('issue-action-addToOrderBook'));
      fireEvent.click(await screen.findByTestId('issue-action-addToOrderBook-option-2026-12-01-book'));

      await waitFor(() => expect(itemPosts(fetchMock)).toHaveLength(1));
      expect(String(itemPosts(fetchMock)[0]![0])).toBe('/api/orders/2026-12-01-book/items');
      expect(fetchMock).not.toHaveBeenCalledWith('/api/orders/from-epic', expect.anything());
    });
  });

  it('selects Quick from the primary-strip submenu and closes it', async () => {
    const fetchMock = mockFetch();
    vi.stubGlobal('fetch', fetchMock);
    mockStore({
      currentIssue: issue({ status: 'In Progress', hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1' }),
      currentAgent: agent({ status: 'stopped' }),
      // PAN-4198: Request review is gated on the work state with no PR yet.
      derived: { 'PAN-1': { issueId: 'PAN-1', state: 'working' } },
    });
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="primary-strip" pinRight={['requestReview']} />);

    fireEvent.click(screen.getByTestId('issue-action-requestReview'));
    fireEvent.click(screen.getByTestId('issue-action-requestReview-option-quick'));

    expect(screen.queryByTestId('issue-action-submenu-requestReview')).not.toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/review/PAN-1/trigger',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ reviewMode: 'quick' }),
      }),
    ));
  });

  it('closes the primary-strip submenu from its backdrop without invoking', () => {
    const fetchMock = mockFetch();
    vi.stubGlobal('fetch', fetchMock);
    mockStore({
      currentIssue: issue({ status: 'In Progress', hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1' }),
      currentAgent: agent({ status: 'stopped' }),
      // PAN-4198: Request review is gated on the work state with no PR yet.
      derived: { 'PAN-1': { issueId: 'PAN-1', state: 'working' } },
    });
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="primary-strip" pinRight={['requestReview']} />);

    const trigger = screen.getByTestId('issue-action-requestReview');
    fireEvent.click(trigger);
    const submenu = screen.getByTestId('issue-action-submenu-requestReview');
    fireEvent.click(submenu.previousElementSibling as HTMLElement);

    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('issue-action-submenu-requestReview')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/review/PAN-1/trigger', expect.anything());
  });

  it('pins registry actions and declared components after a flex spacer', () => {
    mockStore({
      currentIssue: issue({ hasPlan: true, workspacePath: '/tmp/pan-1' }),
      derived: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'ready',
          pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
        },
      },
    });

    renderMenu(
      <IssueActionMenu
        issueId="PAN-1"
        mode="primary-strip"
        pinRight={['viewPr']}
        pinned={[{ key: 'tasks', render: <button type="button">Pinned tasks</button> }]}
      />,
    );

    expect(screen.getByTestId('issue-action-pin-spacer')).toBeInTheDocument();
    expect(screen.getByTestId('issue-action-viewPr')).toHaveTextContent('Open pull request');
    expect(screen.getByText('Pinned tasks')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    const overflow = screen.getByTestId('issue-action-overflow-menu');
    expect(within(overflow).queryByTestId('issue-action-viewPr')).not.toBeInTheDocument();
    expect(within(overflow).queryByTestId('issue-action-tasks')).not.toBeInTheDocument();
    expect(within(overflow).queryByText('Pinned tasks')).not.toBeInTheDocument();
  });

  it('drops a requested registry pin entirely when it is gated (PAN-4198 FR-1)', () => {
    renderMenu(
      <IssueActionMenu
        issueId="PAN-1"
        mode="primary-strip"
        pinRight={['viewPr']}
      />,
    );

    expect(screen.queryByTestId('issue-action-viewPr')).not.toBeInTheDocument();
    expect(screen.queryByTestId('issue-action-pin-spacer')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    const overflow = screen.getByTestId('issue-action-overflow-menu');
    // There is no PR to open, so Open pull request is neither pinned nor listed
    // in the overflow — it used to sit there disabled with a reason.
    expect(within(overflow).queryByTestId('issue-action-disabled-viewPr')).not.toBeInTheDocument();
    expect(within(overflow).queryByTestId('issue-action-viewPr')).not.toBeInTheDocument();
  });

  it('shows the items of its place at the end, and a press closes the menu and returns the focus (PAN-8431)', () => {
    const onSelect = vi.fn();
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="primary-strip" extraItems={[{ key: 'down', label: 'Move down', onSelect }]} />);
    const trigger = screen.getByTestId('issue-action-overflow-button');
    fireEvent.click(trigger);
    const items = within(screen.getByTestId('issue-action-overflow-menu')).getAllByRole('menuitem');
    expect(items.length).toBeGreaterThan(1);
    expect(items.at(-1)).toHaveTextContent('Move down');
    fireEvent.click(items.at(-1)!);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('issue-action-overflow-menu')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('renders only registry-backed action rows in grouped overflow', () => {
    renderMenu(
      <IssueActionMenu
        issueId="PAN-1"
        mode="overflow-only"
        pinned={[{ key: 'merge', render: <button type="button">Merge component</button> }]}
      />,
    );

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Danger' }));

    const registryKeys = new Set(ISSUE_ACTIONS.map((action) => action.key));
    const renderedActionKeys = Array.from(
      screen.getByTestId('issue-action-overflow-menu').querySelectorAll<HTMLElement>('[data-testid^="issue-action-"]'),
    )
      .map((element) => element.dataset.testid ?? '')
      .filter((testId) => testId !== 'issue-action-overflow-menu' && testId !== 'issue-action-explain-toggle')
      .map((testId) => testId.replace('issue-action-disabled-', '').replace('issue-action-', ''));

    expect(renderedActionKeys.length).toBeGreaterThan(0);
    expect(renderedActionKeys.every((key) => registryKeys.has(key as never))).toBe(true);
    expect(within(screen.getByTestId('issue-action-overflow-menu')).queryByText('Merge component')).not.toBeInTheDocument();
  });

  it('opens a confirmation dialog before destructive actions can run', async () => {
    const fetchMock = mockFetch();
    vi.stubGlobal('fetch', fetchMock);
    // PAN-4198: Reset to Todo is offered only when there is something to reset.
    mockStore({ currentIssue: issue({ hasPlan: true, workspacePath: '/tmp/pan-1' }) });
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Danger' }));
    fireEvent.click(screen.getByTestId('issue-action-resetIssue'));

    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/issues/PAN-1/reset', expect.anything());

    const confirmButton = screen.getByRole('button', { name: 'Reset to Todo' });
    expect(confirmButton).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Confirmation text'), { target: { value: 'Reset to Todo' } });
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/issues/PAN-1/reset', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ deleteWorkspace: true }),
      }));
    });
  });

  // PAN-4198 D6: the `wipe` entry left the registry (RETIREMENT_AUDIT row
  // "wipe" → resetIssue in issueActions.parity.test.tsx). Its deep-wipe case
  // is gone with it; the Reset to Todo case above pins the same
  // `{ deleteWorkspace: true }` body through the surviving action.

  it('renders disabled actions with a tooltip reason', () => {
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="inline" />);

    expect(screen.getByTestId('issue-action-startAgent')).toBeDisabled();
    expect(screen.getByTestId('issue-action-startAgent')).toHaveAttribute('title', expect.stringContaining('after planning'));
  });

  it('opens the existing PanOpenInPicker for the open action', async () => {
    mockStore({ currentIssue: issue({ workspacePath: '/tmp/pan-1' }) });
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    fireEvent.click(screen.getByTestId('issue-action-open'));

    expect(await screen.findByRole('dialog', { name: 'Open workspace' })).toBeInTheDocument();
    expect(screen.getByTestId('pan-open-picker')).toHaveTextContent('/tmp/pan-1');
  });

  it('closes the open dialog with Escape or backdrop click', async () => {
    mockStore({ currentIssue: issue({ workspacePath: '/tmp/pan-1' }) });
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    fireEvent.click(screen.getByTestId('issue-action-open'));
    expect(await screen.findByRole('dialog', { name: 'Open workspace' })).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Open workspace' }), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Open workspace' })).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    fireEvent.click(screen.getByTestId('issue-action-open'));
    await screen.findByRole('dialog', { name: 'Open workspace' });

    const scrim = document.querySelector('[data-component="modal-scrim"]')!;
    fireEvent.mouseDown(scrim);
    fireEvent.click(scrim);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Open workspace' })).not.toBeInTheDocument());
  });

  it('restores focus to the overflow trigger when the open dialog closes', async () => {
    mockStore({ currentIssue: issue({ workspacePath: '/tmp/pan-1' }) });
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    // PAN-6446: the first click swaps the lazy shell for the loaded menu, whose
    // trigger is the one focus returns to.
    const trigger = screen.getByTestId('issue-action-overflow-button');
    fireEvent.click(screen.getByTestId('issue-action-open'));
    expect(await screen.findByRole('dialog', { name: 'Open workspace' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('omits Open in editor until a workspace exists (PAN-4198 FR-1)', () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/planning-state')) return Response.json({ hasPlan: false, hasTasks: false, tasksCount: 0, planningComplete: false });
      if (url.includes('/api/workspaces/')) return Response.json({ exists: false, issueId: 'PAN-1' });
      return Response.json({ success: true });
    }));

    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    expect(screen.queryByTestId('issue-action-disabled-open')).not.toBeInTheDocument();
    expect(screen.queryByTestId('issue-action-open')).not.toBeInTheDocument();
  });

  it('offers Open in editor once the workspace exists', () => {
    mockStore({ currentIssue: issue({ workspacePath: '/tmp/pan-1' }) });
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    expect(screen.getByTestId('issue-action-open')).toBeInTheDocument();
  });

  it('opens the shared tell dialog and sends the entered message', async () => {
    const fetchMock = mockFetch();
    vi.stubGlobal('fetch', fetchMock);
    mockStore({ currentIssue: issue({ hasPlan: true, workspacePath: '/tmp/pan-1' }), currentAgent: agent({ status: 'running' }) });
    renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    fireEvent.click(screen.getByTestId('issue-action-tell'));

    expect(screen.getByRole('dialog', { name: 'Message agent' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Message to send to the agent'), { target: { value: 'Please continue' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/agents/agent-pan-1/tell', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ message: 'Please continue' }),
      }));
    });
  });


  describe('while the server is unreachable (PAN-4279)', () => {
    function openRunningAgentMenu() {
      mockStore({ currentIssue: issue({ hasPlan: true, workspacePath: '/tmp/pan-1' }), currentAgent: agent({ status: 'running' }) });
      renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);
      fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
      return screen.getByTestId('issue-action-overflow-menu');
    }

    it('keeps Message agent visible but disabled, with the offline reason', () => {
      useConnectionState.setState({ serverReachable: false, streamLive: false, restarting: false });
      const menu = openRunningAgentMenu();

      const item = within(menu).getByTestId('issue-action-tell');
      expect(item).toBeDisabled();
      expect(within(menu).getByTestId('issue-action-disabled-tell')).toHaveAttribute('title', OFFLINE_ACTION_REASON);
      expect(OFFLINE_ACTION_REASON).toBe("Can't reach the Overdeck server — available again when it reconnects.");
    });

    it('disables Message agent during a planned restart too', () => {
      useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: true });
      const menu = openRunningAgentMenu();
      expect(within(menu).getByTestId('issue-action-tell')).toBeDisabled();
    });

    it('keeps Message agent enabled while only live updates are delayed', () => {
      useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false });
      const menu = openRunningAgentMenu();
      expect(within(menu).getByTestId('issue-action-tell')).toBeEnabled();
      expect(within(menu).queryByTestId('issue-action-disabled-tell')).toBeNull();
    });

    it('keeps actions without a server endpoint enabled', () => {
      useConnectionState.setState({ serverReachable: false, streamLive: false, restarting: false });
      mockStore({
        currentIssue: issue({ hasPlan: true }),
        derived: { 'PAN-1': { issueId: 'PAN-1', state: 'planned' } },
        panes: { 'pane-plan': { id: 'pane-plan', issue: 'PAN-1', role: 'plan', harness: 'claude-code', model: 'claude-opus-5', state: 'working' } },
      });
      renderMenu(<IssueActionMenu issueId="PAN-1" mode="overflow-only" />);
      fireEvent.click(screen.getByTestId('issue-action-overflow-button'));

      const menu = screen.getByTestId('issue-action-overflow-menu');
      expect(within(menu).getAllByTestId('issue-action-watchPlanning')[0]).toBeEnabled();
    });
  });

  it('opens only the menu of the drawer, also while the card of the same issue is behind it (PAN-8027)', async () => {
    const card = <div data-testid="card"><IssueActionMenu issueId="PAN-1" mode="overflow-only" /></div>;
    const drawer = <div data-testid="drawer"><IssueActionMenu issueId="PAN-1" mode="next-step" menuScope="drawer" /></div>;
    const { unmount } = renderMenu(<>{card}{drawer}</>);
    const actions = () => within(screen.getByTestId('drawer')).getByTestId('issue-action-overflow-button');
    fireEvent.click(actions());
    await waitFor(() => expect(actions()).toHaveAttribute('aria-expanded', 'true'));
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    expect(within(screen.getByTestId('card')).getByTestId('issue-action-overflow-button')).toHaveAttribute('aria-expanded', 'false');

    // A new mount keeps it open (PAN-2937).
    unmount();
    renderMenu(<>{card}{drawer}</>);
    expect(actions()).toHaveAttribute('aria-expanded', 'true');
  });

  describe('next-step mode (PAN-6327)', () => {
    // A planned issue with a stopped agent: Start work and Show plan and tasks are enabled.
    function mockPlannedIssue() {
      mockStore({ currentIssue: issue({ hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1' }), currentAgent: agent() });
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/planning-state')) return Response.json({ hasPlan: true, hasTasks: true, tasksCount: 2, planningComplete: true });
        if (url.includes('/api/workspaces/')) return Response.json({ exists: true, issueId: 'PAN-1', path: '/tmp/pan-1' });
        if (url.includes('/has-session')) return Response.json({ lifecycle: { canResumeSession: false } });
        return Response.json({ success: true });
      }));
    }

    it('renders the filled step and the outlined step with their classes', () => {
      mockPlannedIssue();
      renderMenu(
        <IssueActionMenu
          issueId="PAN-1"
          mode="next-step"
          steps={[{ kind: 'action', key: 'startAgent', style: 'fill' }, { kind: 'action', key: 'tasks', style: 'outline' }]}
        />,
      );

      const start = screen.getByTestId('issue-action-startAgent');
      const tasks = screen.getByTestId('issue-action-tasks');
      expect(start).toHaveClass('bg-primary');
      expect(start).toHaveClass('whitespace-nowrap');
      expect(tasks).toHaveClass('border-border');
      expect(tasks).not.toHaveClass('bg-primary');
      expect(screen.getAllByRole('button').filter((button) => button.classList.contains('bg-primary'))).toHaveLength(1);
    });

    describe('a plan that is on the branch of the issue only (PAN-8011)', () => {
      const planned = { 'PAN-1': { issueId: 'PAN-1', state: 'planned' } };
      const band = <IssueTopBand issueId="PAN-1" agents={[]} onOpenAgentConversation={() => {}} />;
      const modes = [
        ['the menu of a row', <IssueActionMenu issueId="PAN-1" mode="overflow-only" />],
        ['the strip', <IssueActionMenu issueId="PAN-1" mode="inline" />],
        ['the header', <IssueActionMenu issueId="PAN-1" mode="next-step" />],
        ['the top of the issue', band],
      ] as const;
      const has = (key: string) => {
        const more = screen.queryByTestId('issue-action-overflow-button');
        if (more && !screen.queryByTestId('issue-action-overflow-menu')) fireEvent.click(more);
        return screen.queryAllByTestId(`issue-action-${key}`).some((button) => !(button as HTMLButtonElement).disabled);
      };

      // PAN-8089: the top of the issue keeps the place of its button empty until the pickup state is read.
      const settled = () => waitFor(() => expect(screen.queryByTestId('issue-band-button-place')).toBeNull());

      it.each(modes)('%s offers Start work, not Plan', async (_name, ui) => {
        mockStore({ currentIssue: issue({ state: 'in_progress', hasPlan: false }), derived: planned });
        renderMenu(ui);
        await settled();
        expect(has('startAgent')).toBe(true);
        expect(has('plan')).toBe(false);
      });

      it.each(modes.flatMap(([name, ui]) => [
        [name, 'with a plan in its row', { hasPlan: true, hasTasks: true }, planned, ui],
        [name, 'with a plan on its branch', { hasPlan: false }, planned, ui],
        [name, 'without a plan', { hasPlan: false }, {}, ui],
      ] as const))('%s offers no start for an epic %s (PAN-8078)', async (_name, _plan, row, derived, ui) => {
        mockStore({ currentIssue: issue({ state: 'in_progress', labels: ['epic'], ...row }), derived });
        renderMenu(ui);
        await settled();
        expect(has('startAgent')).toBe(false);
        expect(has('plan')).toBe(false);
      });

      it('Start work posts to /api/agents and never to start-planning', async () => {
        mockStore({ currentIssue: issue({ state: 'in_progress', hasPlan: false }), derived: planned });
        renderMenu(band);
        fireEvent.click(await screen.findByTestId('issue-action-startAgent'));
        const posted = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => String(url));
        await waitFor(() => expect(posted()).toContain('/api/agents'));
        expect(posted().some((url) => url.includes('start-planning'))).toBe(false);
      });
    });

    describe('a parked issue (PAN-8026)', () => {
      const parked = (planWritten?: true) => ({ 'PAN-1': { issueId: 'PAN-1', state: 'parked', ...(planWritten ? { planWritten } : {}) } });
      const openMenu = () => {
        renderMenu(<IssueActionMenu issueId="PAN-1" mode="next-step" steps={[]} />);
        fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
        return within(screen.getByTestId('issue-action-overflow-menu'));
      };
      const posted = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => String(url));

      it('with a written plan offers Start, asks once, and then starts', async () => {
        mockStore({ currentIssue: issue({ hasPlan: false, labels: ['parked'] }), derived: parked(true) });
        const menu = openMenu();
        expect(menu.queryByTestId('issue-action-plan')).not.toBeInTheDocument();
        fireEvent.click(menu.getByTestId('issue-action-startAgent'));

        const question = await screen.findByRole('alertdialog', { name: 'Start PAN-1?' });
        expect(question).toHaveTextContent('It was set aside, so nothing starts it by itself. It keeps that mark.');
        expect(posted()).not.toContain('/api/agents');
        fireEvent.click(within(question).getByRole('button', { name: 'Start anyway' }));
        await waitFor(() => expect(posted()).toContain('/api/agents'));
        expect(screen.queryByRole('button', { name: 'Start anyway' })).not.toBeInTheDocument();
      });

      it('without a plan offers Plan and start, and no Start', () => {
        mockStore({ currentIssue: issue({ hasPlan: false, labels: ['parked'] }), derived: parked() });
        const menu = openMenu();
        expect(menu.getByTestId('issue-action-plan')).toHaveTextContent('Plan and start…');
        expect(menu.queryByTestId('issue-action-startAgent')).not.toBeInTheDocument();
      });
    });

    describe('Rebuild & start (PAN-8078)', () => {
      const REBUILD = '/api/workspaces/PAN-1/rebuild-and-start';
      const posts = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => String(url)).filter((url) => url === REBUILD);
      function Rebuild() {
        const view = useIssueActions('PAN-1').all.find(({ action }) => action.key === 'rebuildAndStart')!;
        return <button type="button" disabled={!view.enabled || view.isPending} onClick={view.invoke}>Rebuild</button>;
      }
      const press = (marks: Record<string, unknown>) => {
        vi.stubGlobal('fetch', mockFetch(marks));
        mockStore({ currentIssue: issue({ hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1' }), derived: { 'PAN-1': { issueId: 'PAN-1', state: 'planned' } } });
        renderMenu(<Rebuild />);
        fireEvent.click(screen.getByRole('button', { name: 'Rebuild' }));
      };

      it('starts at once when nothing holds the issue back', async () => {
        press({});
        await waitFor(() => expect(posts()).toHaveLength(1));
        expect(screen.queryByRole('alertdialog')).toBeNull();
      });

      it.each([['Cancel', 0], ['Start anyway', 1]] as const)('asks once for an issue that the server knows as ruled out: %s', async (answer, sent) => {
        press({ vetoed: true });
        const question = await screen.findByRole('alertdialog', { name: 'Start PAN-1?' });
        expect(question).toHaveTextContent('It was ruled out, so nothing starts it by itself. It keeps that mark.');
        // Pending while it asks, so a second press sends nothing.
        expect(screen.getByText('Rebuild')).toBeDisabled();
        expect(posts()).toEqual([]);
        fireEvent.click(within(question).getByRole('button', { name: answer }));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Rebuild' })).toBeEnabled());
        expect(screen.queryByRole('alertdialog')).toBeNull();
        expect(posts()).toHaveLength(sent);
      });
    });

    describe('Get help (PAN-8026)', () => {
      it('opens a new request about the issue in its tracker', () => {
        const open = vi.fn();
        vi.stubGlobal('open', open);
        mockStore({ currentIssue: issue({ url: 'https://github.com/eltmon/overdeck/issues/1' }) });
        renderMenu(<IssueActionMenu issueId="PAN-1" mode="next-step" steps={[]} />);
        fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
        fireEvent.click(screen.getByTestId('issue-action-getHelp'));
        expect(open).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/github\.com\/eltmon\/overdeck\/issues\/new\?title=/), '_blank', 'noopener,noreferrer');
      });

      it('is not in the menu when the tracker has no page for it', () => {
        renderMenu(<IssueActionMenu issueId="PAN-1" mode="next-step" steps={[]} />);
        fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
        expect(screen.queryByTestId('issue-action-getHelp')).not.toBeInTheDocument();
      });
    });

    describe('Send to bot (PAN-8191)', () => {
      afterEach(() => window.history.replaceState(null, '', '/'));

      it.each([
        ['https://linear.app/example/issue/PAN-1/a-title', 'https://linear.app/example/issue/PAN-1/a-title'],
        // The server knows no such page, so the id says which issue it is.
        ['https://example.test/PAN-1', 'PAN-1'],
      ])('opens the page that sends %s', (url, target) => {
        mockStore({ currentIssue: issue({ url }) });
        renderMenu(<IssueActionMenu issueId="PAN-1" mode="next-step" steps={[]} />);
        fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
        fireEvent.click(screen.getByTestId('issue-action-sendToBot'));
        expect(window.location.pathname + window.location.search).toBe(`/bots?${new URLSearchParams({ send: target })}`);
      });
    });

    it('labels the menu button Actions', () => {
      renderMenu(<IssueActionMenu issueId="PAN-1" mode="next-step" steps={[]} />);

      const trigger = screen.getByTestId('issue-action-overflow-button');
      expect(trigger).toHaveTextContent('Actions');
      expect(trigger).not.toHaveTextContent(/more/);
      expect(trigger).toHaveAttribute('aria-label', 'Issue actions');
    });

    it('skips a step whose action is not enabled', () => {
      mockPlannedIssue();
      renderMenu(
        <IssueActionMenu
          issueId="PAN-1"
          mode="next-step"
          steps={[{ kind: 'action', key: 'merge', style: 'fill' }, { kind: 'action', key: 'startAgent', style: 'outline' }]}
        />,
      );

      expect(screen.queryByTestId('issue-action-merge')).not.toBeInTheDocument();
      expect(screen.getByTestId('issue-action-startAgent')).toBeInTheDocument();
    });

    it('renders the leading slot before the steps', () => {
      mockPlannedIssue();
      renderMenu(
        <IssueActionMenu
          issueId="PAN-1"
          mode="next-step"
          leading={<button type="button" data-testid="leading-release">Release for pickup</button>}
          steps={[{ kind: 'action', key: 'startAgent', style: 'outline' }]}
        />,
      );

      const leading = screen.getByTestId('leading-release');
      expect(leading.compareDocumentPosition(screen.getByTestId('issue-action-startAgent')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('lists Close out in the Actions menu of a merged issue without a header button (PAN-7452)', () => {
      mockStore({
        currentIssue: issue({ status: 'In Review', state: 'in_review', hasPlan: true, labels: ['verifying-on-main'] }),
        derived: { 'PAN-1': { issueId: 'PAN-1', state: 'merged', closeOut: { status: 'not-live' } } },
      });
      renderMenu(<IssueActionMenu issueId="PAN-1" mode="next-step" steps={[]} />);

      expect(screen.queryByTestId('issue-action-closeOut')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
      expect(within(screen.getByTestId('issue-action-overflow-menu')).getAllByText(/close out/i).length).toBeGreaterThan(0);
    });

    it('lists Message agent and Finish work and start review in the Actions menu for a working issue', () => {
      mockStore({
        currentIssue: issue({ status: 'In Progress', state: 'in_progress', hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1' }),
        currentAgent: agent({ status: 'running' }),
        derived: { 'PAN-1': { issueId: 'PAN-1', state: 'working' } },
        panes: { 'pane-work': { id: 'pane-work', issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'claude-opus-5', state: 'working' } },
      });

      renderMenu(<IssueActionMenu issueId="PAN-1" mode="next-step" steps={[]} />);

      expect(screen.queryByTestId('issue-action-tell')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
      const menu = screen.getByTestId('issue-action-overflow-menu');
      expect(within(menu).getAllByText('Message agent').length).toBeGreaterThan(0);
      expect(within(menu).getAllByText('Finish work and start review').length).toBeGreaterThan(0);
    });
  });
});
