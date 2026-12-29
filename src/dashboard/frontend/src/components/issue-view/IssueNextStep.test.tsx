import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../DialogProvider';
import { useDashboardStore } from '../../lib/store';
import type { Agent, Issue } from '../../types';
import { IssueNextStep } from './IssueNextStep';

// PAN-6327 WI-6d: the header's next step, through the real action registry.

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

function pickupState(flags: Record<string, boolean>) {
  return {
    issueId: 'PAN-1',
    state: {
      ready: false, planned: false, parked: false, vetoed: false, blocksMain: false,
      inPipeline: false, released: false, objection: false, gate: 'auto',
      ...flags,
    },
    gate: 'auto',
    planning: null,
    inSequence: true,
  };
}

function stubFetch({ planned, pickup }: { planned: boolean; pickup: ReturnType<typeof pickupState> }) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/dashboard/session')) return Response.json({ csrfToken: 'test-csrf-token' });
    if (init?.method === 'POST') return Response.json({ success: true });
    if (url.startsWith('/api/backlog/issue-state')) return Response.json(pickup);
    if (url.includes('/planning-state')) return Response.json({ hasPlan: planned, hasTasks: planned, tasksCount: planned ? 2 : 0, planningComplete: planned });
    if (url.includes('/api/workspaces/')) return Response.json({ exists: true, issueId: 'PAN-1', path: '/tmp/pan-1' });
    if (url.includes('/has-session')) return Response.json({ lifecycle: { canResumeSession: false } });
    return Response.json({ success: true });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function mockStore({ currentIssue, currentAgent, derived = {}, panes = {} }: {
  currentIssue: Issue; currentAgent?: Agent; derived?: Record<string, unknown>; panes?: Record<string, unknown>;
}) {
  useDashboardStore.setState({
    issuesRaw: [currentIssue],
    agentsById: currentAgent ? { [currentAgent.id]: currentAgent } : {},
    derivedIssueStateByIssueId: derived,
    backendPanesById: panes,
    drawer: { issueId: null, tab: 'overview' },
  } as Parameters<typeof useDashboardStore.setState>[0]);
}

function renderNextStep() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider><IssueNextStep issueId="PAN-1" /></DialogProvider>
    </QueryClientProvider>,
  );
}

function filledButtons() {
  return screen.getAllByRole('button').filter((button) => button.classList.contains('bg-primary'));
}

function mockWorkingIssue() {
  stubFetch({ planned: true, pickup: pickupState({ ready: true, planned: true, released: true }) });
  mockStore({
    currentIssue: issue({ status: 'In Progress', state: 'in_progress', hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1' }),
    currentAgent: agent({ status: 'running' }),
    derived: { 'PAN-1': { issueId: 'PAN-1', state: 'working' } },
    panes: { 'pane-work': { id: 'pane-work', issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'claude-opus-5', state: 'working' } },
  });
}

describe('IssueNextStep', () => {
  beforeEach(() => {
    useDashboardStore.setState({ agentsById: {}, derivedIssueStateByIssueId: {}, backendPanesById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows "Plan and start…" filled and no second filled button for an unplanned issue', async () => {
    stubFetch({ planned: false, pickup: pickupState({ ready: true }) });
    mockStore({ currentIssue: issue(), derived: { 'PAN-1': { issueId: 'PAN-1', state: 'backlog' } } });

    renderNextStep();

    const plan = await screen.findByTestId('issue-action-plan');
    expect(plan).toHaveTextContent('Plan and start…');
    expect(plan).toHaveAttribute('data-emphasis', 'fill');
    await waitFor(() => expect(filledButtons()).toHaveLength(1));
  });

  it('leaves the reason of a failed start to the line under the title (PAN-8025)', async () => {
    stubFetch({ planned: true, pickup: pickupState({ ready: true, planned: true, released: true }) });
    const start = { phase: 'failed', step: 'work', reason: 'No space left on device', at: '2026-12-29T10:00:00.000Z' };
    mockStore({ currentIssue: issue({ hasPlan: true, hasTasks: true }), derived: { 'PAN-1': { issueId: 'PAN-1', state: 'planned', start } } });
    renderNextStep();
    expect(await screen.findByTestId('issue-action-startAgent')).toBeInTheDocument();
    expect(screen.queryByText(/No space left on device/)).toBeNull();
  });

  it.each([
    ['no state yet', {}], ['a pull request nobody knows of yet', { 'PAN-1': { issueId: 'PAN-1', state: 'backlog', prUnknown: true } }],
  ])('offers neither a plan nor a start with %s (PAN-7425)', async (_, derived) => {
    const fetchMock = stubFetch({ planned: false, pickup: pickupState({ ready: true }) });
    mockStore({ currentIssue: issue(), derived });
    renderNextStep();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByTestId('issue-action-plan')).toBeNull();
    expect(screen.queryByTestId('issue-action-startAgent')).toBeNull();
  });

  it('shows Release for pickup filled for a planned, unreleased issue and POSTs the released label', async () => {
    const fetchMock = stubFetch({ planned: true, pickup: pickupState({ ready: true, planned: true, inPipeline: true }) });
    mockStore({ currentIssue: issue({ hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1' }), currentAgent: agent(), derived: { 'PAN-1': { issueId: 'PAN-1', state: 'planned' } } });

    renderNextStep();

    const release = await screen.findByTestId('issue-next-release');
    expect(release).toHaveTextContent('Release for pickup');
    expect(release).toHaveClass('bg-primary');
    expect(filledButtons()).toHaveLength(1);
    expect(screen.getByTestId('issue-action-startAgent')).toHaveAttribute('data-emphasis', 'outline');

    fireEvent.click(release);
    await waitFor(() => {
      const posts = fetchMock.mock.calls
        .filter(([input, init]) => String(input) === '/api/backlog/sequence/labels' && init?.method === 'POST')
        .map(([, init]) => String(init?.body));
      expect(posts).toEqual([JSON.stringify({ issueId: 'PAN-1', released: true })]);
    });
  });

  it('shows no button while a work agent runs', () => {
    mockWorkingIssue();

    renderNextStep();

    const buttons = screen.getAllByRole('button');
    expect(buttons.map((button) => button.getAttribute('data-testid'))).toEqual(['issue-action-overflow-button']);
    expect(screen.queryByTestId('issue-action-tell')).toBeNull();
    expect(screen.queryByTestId('issue-action-doneWork')).toBeNull();
  });

  it('lists Message agent and Finish work and start review in the Actions menu', () => {
    mockWorkingIssue();

    renderNextStep();
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));

    const menu = screen.getByTestId('issue-action-overflow-menu');
    expect(within(menu).getAllByText('Message agent').length).toBeGreaterThan(0);
    expect(within(menu).getAllByText('Finish work and start review').length).toBeGreaterThan(0);
  });

  it('labels the menu button Actions', () => {
    mockWorkingIssue();

    renderNextStep();

    const trigger = screen.getByTestId('issue-action-overflow-button');
    expect(trigger).toHaveTextContent('Actions');
    expect(trigger).toHaveAttribute('aria-label', 'Issue actions');
  });
});
