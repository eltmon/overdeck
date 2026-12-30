import type { ComponentProps } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { BackendPane, DerivedIssueState, Issue, Agent } from '../types';
// PAN-1048 — SpecialistAgent retired; specialist-style indicators now come
// from role-tagged AgentSnapshots passed through the `specialists` prop.
import { applyDerivedStateToIssue, getPipelineCallToAction, groupByCanceledType, groupByLabels, groupByStatus, IssueCard, KanbanBoard, ListIssueRow, shouldShowAgentDoneBadge, shouldShowReviewReadyBadge, FeatureCard, CompactChildCard, DroppableColumn } from './KanbanBoard';
import { useDashboardStore } from '../lib/store';
import { DialogProvider } from './DialogProvider';
import IssueCardPrimitive from './primitives/IssueCard';

const mockUseDroppable = vi.fn(() => ({ isOver: false, setNodeRef: vi.fn() }));

vi.mock('@dnd-kit/core', async () => {
  const actual = await vi.importActual<typeof import('@dnd-kit/core')>('@dnd-kit/core');
  return {
    ...actual,
    useDroppable: (...args: Parameters<typeof import('@dnd-kit/core')['useDroppable']>) => mockUseDroppable(...args),
  };
});

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

describe('groupByLabels', () => {
  const createMockIssue = (id: string, labels: string[]): Issue => ({
    id,
    identifier: `TEST-${id}`,
    title: `Test Issue ${id}`,
    description: '',
    status: 'Todo',
    priority: 3,
    labels,
    url: `https://test.com/${id}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    project: {
      id: 'proj-1',
      name: 'Test Project',
      color: '#000',
      icon: 'test',
    },
    source: 'github',
  });

  it('should group issues by single labels', () => {
    const issues: Issue[] = [
      createMockIssue('1', ['bug']),
      createMockIssue('2', ['feature']),
      createMockIssue('3', ['bug']),
    ];

    const result = groupByLabels(issues);

    expect(result['bug']).toHaveLength(2);
    expect(result['feature']).toHaveLength(1);
    expect(result['bug'].map(i => i.id)).toContain('1');
    expect(result['bug'].map(i => i.id)).toContain('3');
    expect(result['feature'].map(i => i.id)).toContain('2');
  });

  it('should group issues with multiple labels into each label group', () => {
    const issues: Issue[] = [
      createMockIssue('1', ['bug', 'urgent']),
      createMockIssue('2', ['feature']),
    ];

    const result = groupByLabels(issues);

    expect(result['bug']).toHaveLength(1);
    expect(result['urgent']).toHaveLength(1);
    expect(result['bug'][0].id).toBe('1');
    expect(result['urgent'][0].id).toBe('1');
    expect(result['feature']).toHaveLength(1);
  });

  it('should put issues with no labels into Uncategorized', () => {
    const issues: Issue[] = [
      createMockIssue('1', []),
      createMockIssue('2', ['bug']),
      createMockIssue('3', []),
    ];

    const result = groupByLabels(issues);

    expect(result['Uncategorized']).toHaveLength(2);
    expect(result['Uncategorized'].map(i => i.id)).toContain('1');
    expect(result['Uncategorized'].map(i => i.id)).toContain('3');
    expect(result['bug']).toHaveLength(1);
  });

  it('should sort groups alphabetically', () => {
    const issues: Issue[] = [
      createMockIssue('1', ['zebra']),
      createMockIssue('2', ['alpha']),
      createMockIssue('3', ['beta']),
    ];

    const result = groupByLabels(issues);
    const keys = Object.keys(result);

    expect(keys[0]).toBe('alpha');
    expect(keys[1]).toBe('beta');
    expect(keys[2]).toBe('zebra');
  });

  it('should handle empty issues array', () => {
    const result = groupByLabels([]);
    expect(Object.keys(result)).toHaveLength(0);
  });

  it('should handle undefined labels as empty', () => {
    const issue: Issue = {
      ...createMockIssue('1', []),
      labels: undefined as unknown as string[],
    };

    const result = groupByLabels([issue]);
    expect(result['Uncategorized']).toHaveLength(1);
  });

  it('should put Uncategorized at the end when sorting', () => {
    const issues: Issue[] = [
      createMockIssue('1', []),
      createMockIssue('2', ['alpha']),
    ];

    const result = groupByLabels(issues);
    const keys = Object.keys(result);

    expect(keys[keys.length - 1]).toBe('Uncategorized');
  });
});

describe('applyDerivedStateToIssue', () => {
  const createMockIssue = (overrides: Partial<Issue> = {}): Issue => ({
    id: 'issue-1',
    identifier: 'TEST-123',
    title: 'Test Issue',
    description: '',
    status: 'In Review',
    priority: 3,
    labels: ['in-review', 'Review Ready'],
    url: 'https://test.com/TEST-123',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    project: {
      id: 'proj-1',
      name: 'Test Project',
      color: '#000',
      icon: 'test',
    },
    source: 'github',
    ...overrides,
  });

  it('moves a merged issue to Done immediately', () => {
    const issue = createMockIssue();

    const result = applyDerivedStateToIssue(issue, { issueId: 'TEST-123', state: 'merged' });

    expect(result.status).toBe('Done');
    expect(result.targetCanonicalState).toBe('done');
    expect(result.labels).toContain('merged');
    expect(result.labels.map((label) => label.toLowerCase())).not.toContain('in-review');
    expect(result.labels.map((label) => label.toLowerCase())).not.toContain('review ready');
  });

  it('leaves an unmerged issue exactly as it found it', () => {
    const issue = createMockIssue();

    const result = applyDerivedStateToIssue(issue, { issueId: 'TEST-123', state: 'in-review' });

    expect(result).toBe(issue);
  });
});

describe('shouldShowReviewReadyBadge', () => {
  const createMockIssue = (overrides: Partial<Issue> = {}): Issue => ({
    id: 'issue-1',
    identifier: 'TEST-123',
    title: 'Test Issue',
    description: '',
    status: 'In Review',
    priority: 3,
    labels: ['review ready'],
    url: 'https://test.com/TEST-123',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    project: {
      id: 'proj-1',
      name: 'Test Project',
      color: '#000',
      icon: 'test',
    },
    source: 'github',
    ...overrides,
  });

  it('uses the derived state as the source of truth when present', () => {
    const issue = createMockIssue();

    expect(shouldShowReviewReadyBadge(issue, { issueId: 'TEST-123', state: 'in-review' })).toBe(false);
    expect(shouldShowReviewReadyBadge(issue, { issueId: 'TEST-123', state: 'ready' })).toBe(true);
    expect(shouldShowReviewReadyBadge(issue, { issueId: 'TEST-123', state: 'merged' })).toBe(false);
  });

  it('falls back to the review ready label when no derived state exists', () => {
    const issue = createMockIssue();
    expect(shouldShowReviewReadyBadge(issue)).toBe(true);
  });
});

describe('shouldShowAgentDoneBadge', () => {
  it('shows the done badge while work is still in progress', () => {
    expect(shouldShowAgentDoneBadge({
      issueStatus: 'In Progress',
      isTerminal: false,
      isPipelineStuck: false,
      resolution: 'done',
      hasPendingQuestion: false,
    })).toBe(true);
  });

  it('hides the done badge once the issue is in review', () => {
    expect(shouldShowAgentDoneBadge({
      issueStatus: 'In Review',
      isTerminal: false,
      isPipelineStuck: false,
      resolution: 'done',
      hasPendingQuestion: false,
    })).toBe(false);
  });
});

describe('getPipelineCallToAction', () => {
  it('asks for a fix when the reviewer requested changes', () => {
    expect(getPipelineCallToAction({ issueId: 'TEST-123', state: 'changes-requested' })).toEqual({
      label: 'Next: address review',
      detail: 'The reviewer requested changes.',
      title: 'The PR has a CHANGES_REQUESTED review — push a fix, then re-request review.',
    });
  });

  it('asks for a check fix when the forge reports red checks', () => {
    expect(getPipelineCallToAction({
      issueId: 'TEST-123',
      state: 'in-review',
      pr: { url: 'https://x/pull/1', number: 1, reviewState: 'approved', checks: 'red', mergeable: true },
    })).toEqual({
      label: 'Next: fix checks',
      detail: 'CI checks are failing.',
      title: 'The PR has failing checks — fix them before the merge gate will open.',
    });
  });

  it('asks for a rebase when the forge cannot merge the branch', () => {
    expect(getPipelineCallToAction({
      issueId: 'TEST-123',
      state: 'in-review',
      pr: { url: 'https://x/pull/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: false },
    })).toEqual({
      label: 'Next: rebase',
      detail: 'The branch cannot merge cleanly.',
      title: 'The forge cannot merge this branch — rebase it onto main.',
    });
  });

  it('asks for nothing when the forge is happy', () => {
    expect(getPipelineCallToAction({
      issueId: 'TEST-123',
      state: 'ready',
      pr: { url: 'https://x/pull/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
    })).toBeNull();
  });
});

describe('groupByStatus', () => {
  const createMockIssue = (id: string, status: string, overrides: Partial<Issue> = {}): Issue => ({
    id,
    identifier: `TEST-${id}`,
    title: `Test Issue ${id}`,
    description: '',
    status,
    priority: 3,
    labels: [],
    url: `https://test.com/${id}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    project: {
      id: 'proj-1',
      name: 'Test Project',
      color: '#000',
      icon: 'test',
    },
    source: 'github',
    ...overrides,
  });

  it('places merged issues into the done column', () => {
    const issues: Issue[] = [
      createMockIssue('1', 'Done', { labels: ['merged'] }),
      createMockIssue('2', 'In Review'),
    ];

    const result = groupByStatus(issues);

    expect(result.done.map((issue) => issue.identifier)).toContain('TEST-1');
    expect(result.in_review.map((issue) => issue.identifier)).toContain('TEST-2');
  });
});

describe('ListIssueRow', () => {
  const createMockIssue = (overrides: Partial<Issue> = {}): Issue => ({
    id: 'issue-1',
    identifier: 'TEST-123',
    title: 'Test Issue',
    description: '',
    status: 'Todo',
    priority: 3,
    labels: [],
    url: 'https://test.com/TEST-123',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    project: {
      id: 'proj-1',
      name: 'Test Project',
      color: '#000',
      icon: 'test',
    },
    source: 'github',
    ...overrides,
  });

  const createMockAgent = (overrides: Partial<Agent> = {}): Agent => ({
    id: 'agent-1',
    issueId: 'TEST-123',
    runtime: 'claude-code',
    model: 'test-model',
    status: 'healthy',
    startedAt: new Date().toISOString(),
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  });

  // PAN-1048 — specialist-style agents are now role-tagged AgentSnapshots
  // (review / test / ship) keyed off the `role` primitive.
  const createMockRoleAgent = (overrides: Partial<Agent> = {}): Agent => ({
    id: 'review-1',
    issueId: 'TEST-123',
    runtime: 'claude-code',
    model: 'test-model',
    status: 'running',
    startedAt: new Date().toISOString(),
    consecutiveFailures: 0,
    killCount: 0,
    role: 'review',
    ...overrides,
  });

  it('should render issue identifier and title', () => {
    const issue = createMockIssue();
    render(
      <ListIssueRow
        issue={issue}
        agents={[]}
        specialists={[]}
        issueCosts={{}}
        selectedIssue={null}
        onSelectIssue={vi.fn()}
        onPlan={vi.fn()}
      />
    );

    expect(screen.getByText('TEST-123')).toBeDefined();
    expect(screen.getByText('Test Issue')).toBeDefined();
  });

  it('should show urgent priority for priority 1', () => {
    const issue = createMockIssue({ priority: 1 });
    render(
      <ListIssueRow
        issue={issue}
        agents={[]}
        specialists={[]}
        issueCosts={{}}
        selectedIssue={null}
        onSelectIssue={vi.fn()}
        onPlan={vi.fn()}
      />
    );

    expect(screen.getByText('Urgent')).toBeDefined();
  });

  it.each([[0, 'an epic', { labels: ['epic'] }], [1, 'any other issue', {}]] as const)('has %i plan buttons on %s (PAN-8078)', (count, _name, over) => {
    render(
      <ListIssueRow issue={createMockIssue(over as Partial<Issue>)} agents={[]} specialists={[]} issueCosts={{}} selectedIssue={null} onSelectIssue={vi.fn()} onPlan={vi.fn()} />
    );
    expect(screen.queryAllByTestId('list-plan-TEST-123')).toHaveLength(count);
  });

  it('should show high priority for priority 2', () => {
    const issue = createMockIssue({ priority: 2 });
    render(
      <ListIssueRow
        issue={issue}
        agents={[]}
        specialists={[]}
        issueCosts={{}}
        selectedIssue={null}
        onSelectIssue={vi.fn()}
        onPlan={vi.fn()}
      />
    );

    expect(screen.getByText('High')).toBeDefined();
  });

  it('should show agent running indicator when agent is active', () => {
    const issue = createMockIssue();
    const agents = [createMockAgent({ issueId: 'TEST-123', status: 'healthy' })];
    render(
      <ListIssueRow
        issue={issue}
        agents={agents}
        specialists={[]}
        issueCosts={{}}
        selectedIssue={null}
        onSelectIssue={vi.fn()}
        onPlan={vi.fn()}
      />
    );

    expect(screen.getByTitle('Agent running')).toBeDefined();
  });

  it('should not show running indicator for dead agents', () => {
    const issue = createMockIssue();
    const agents = [createMockAgent({ issueId: 'TEST-123', status: 'dead' })];
    render(
      <ListIssueRow
        issue={issue}
        agents={agents}
        specialists={[]}
        issueCosts={{}}
        selectedIssue={null}
        onSelectIssue={vi.fn()}
        onPlan={vi.fn()}
      />
    );

    expect(screen.queryByTitle('Agent running')).toBeNull();
  });

  it('should show specialist indicators (PAN-1048 role primitive)', () => {
    const issue = createMockIssue();
    const specialists = [
      createMockRoleAgent({ id: 'review-1', role: 'review', issueId: 'TEST-123' }),
      createMockRoleAgent({ id: 'test-1', role: 'test', issueId: 'TEST-123' }),
    ];
    render(
      <ListIssueRow
        issue={issue}
        agents={[]}
        specialists={specialists}
        issueCosts={{}}
        selectedIssue={null}
        onSelectIssue={vi.fn()}
        onPlan={vi.fn()}
      />
    );

    // Title is now `${role} agent` — derived from AgentSnapshot.role.
    expect(screen.getByTitle('review agent')).toBeDefined();
    expect(screen.getByTitle('test agent')).toBeDefined();
  });

  it('should call onSelectIssue when clicked', () => {
    const issue = createMockIssue();
    const onSelectIssue = vi.fn();
    const { container } = render(
      <ListIssueRow
        issue={issue}
        agents={[]}
        specialists={[]}
        issueCosts={{}}
        selectedIssue={null}
        onSelectIssue={onSelectIssue}
        onPlan={vi.fn()}
      />
    );

    fireEvent.click(container.firstChild!);
    expect(onSelectIssue).toHaveBeenCalledWith('TEST-123');
  });

  it('should deselect when clicking already selected issue', () => {
    const issue = createMockIssue();
    const onSelectIssue = vi.fn();
    const { container } = render(
      <ListIssueRow
        issue={issue}
        agents={[]}
        specialists={[]}
        issueCosts={{}}
        selectedIssue="TEST-123"
        onSelectIssue={onSelectIssue}
        onPlan={vi.fn()}
      />
    );

    fireEvent.click(container.firstChild!);
    expect(onSelectIssue).toHaveBeenCalledWith(null);
  });

  it('should have correct external link to tracker', () => {
    const issue = createMockIssue({ url: 'https://github.com/test/repo/issues/123' });
    render(
      <ListIssueRow
        issue={issue}
        agents={[]}
        specialists={[]}
        issueCosts={{}}
        selectedIssue={null}
        onSelectIssue={vi.fn()}
        onPlan={vi.fn()}
      />
    );

    // The identifier leads to the issue in Overdeck; the ExternalLink icon links to the tracker
    expect(screen.getByRole('link', { name: 'TEST-123' })).toHaveAttribute('href', '/issues/TEST-123');

    const links = screen.getAllByRole('link');
    const trackerLink = links.find(l => l.getAttribute('href') === 'https://github.com/test/repo/issues/123');
    expect(trackerLink).toBeDefined();
    expect(trackerLink!.getAttribute('target')).toBe('_blank');
  });
});

describe('KanbanBoard drawer wiring', () => {
  function createBoardIssue(overrides: Partial<Issue> = {}): Issue {
    return {
      id: overrides.identifier ?? 'PAN-1',
      identifier: overrides.identifier ?? 'PAN-1',
      title: overrides.title ?? 'Board drawer issue',
      status: overrides.status ?? 'Todo',
      state: overrides.state ?? 'todo',
      priority: overrides.priority ?? 3,
      labels: overrides.labels ?? [],
      url: `https://example.com/${overrides.identifier ?? 'PAN-1'}`,
      createdAt: '2026-05-18T00:00:00.000Z',
      updatedAt: '2026-05-18T00:00:00.000Z',
      ...overrides,
    };
  }

  function renderBoard(props: Partial<ComponentProps<typeof KanbanBoard>> = {}) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    return render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <KanbanBoard {...props} />
        </DialogProvider>
      </QueryClientProvider>,
    );
  }

  beforeEach(() => {
    window.history.replaceState(null, '', '/board');
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = input.toString();
      if (url === '/api/registered-projects') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      }
      if (url === '/api/disk-alert') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ level: 'ok' }) } as Response);
      }
      if (url === '/api/conversations/pending-input' || url === '/api/agent-requests') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      }
      return Promise.resolve({
        ok: true,
        text: () => Promise.resolve('{}'),
        json: () => Promise.resolve({ issues: [], workspaces: [] }),
      } as Response);
    }));
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      issuesRaw: [createBoardIssue()],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens the issue drawer from a single Board card click without changing selection', async () => {
    const onSelectIssue = vi.fn();
    renderBoard({ selectedIssue: null, onSelectIssue });

    fireEvent.click(await screen.findByTestId('issue-card-PAN-1'));

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1', tab: 'conversation', tabSource: 'pending' });
    expect(window.location.search).toBe('?issue=PAN-1');
    expect(onSelectIssue).not.toHaveBeenCalled();

    useDashboardStore.getState().closeIssue();

    expect(onSelectIssue).not.toHaveBeenCalled();
  });

  // PAN-7198: one plan viewer in the product, so the board opens the full-screen one.
  it('opens the full-screen plan viewer from the plan action of a feature card', async () => {
    useDashboardStore.setState({
      xbriefViewerIssueId: null,
      issuesRaw: [
        createBoardIssue({ identifier: 'F123', source: 'rally', artifactType: 'PortfolioItem/Feature', hasPlan: true }),
        createBoardIssue({ identifier: 'US1', source: 'rally', artifactType: 'HierarchicalRequirement', parentRef: 'F123' }),
      ],
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderBoard();

    fireEvent.click(await screen.findByTestId('action-xbrief-F123'));

    expect(useDashboardStore.getState().xbriefViewerIssueId).toBe('F123');
    expect(screen.queryByRole('dialog')).toBeNull();
    useDashboardStore.getState().closeXbriefViewer();
  });

  // The board shows no cost at all when its read fails, so nothing else would tell.
  it('shows what an issue cost on its card', async () => {
    const other = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => (input.toString() === '/api/costs/by-issue'
      ? Promise.resolve(Response.json({ issues: [{ issueId: 'PAN-1', totalCost: 12.5 }] }))
      : other(input, init)));
    renderBoard();
    expect(await screen.findByTestId('card-cost-PAN-1')).toHaveTextContent('12.5');
  });

  it('Close Out of selected issues asks first, and skips the one with an agent (PAN-8025)', async () => {
    useDashboardStore.setState({
      issuesRaw: [createBoardIssue(), createBoardIssue({ id: '2', identifier: 'PAN-2', title: 'With an agent' })],
      agentsById: { 'agent-pan-2': { id: 'agent-pan-2', issueId: 'PAN-2', status: 'running', role: 'work' } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const other = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => (String(input).endsWith('/api/dashboard/session')
      ? Promise.resolve(Response.json({ csrfToken: 'test' }))
      : other(input, init)));
    const closes = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === '/api/issues/bulk-close-out').map(([, init]) => JSON.parse(String(init?.body)));
    renderBoard();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PAN-1' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PAN-2' }));
    fireEvent.click(screen.getByRole('button', { name: /Close Out/ }));
    const question = screen.getByRole('dialog', { name: 'Close 1 issue?' });
    expect(within(question).getByText('has a running agent, will be skipped').closest('li')).toHaveTextContent('PAN-2');
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    expect(closes()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: /Close Out/ }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close 1 issue' }));
    await waitFor(() => expect(closes()).toEqual([{ issueIds: ['PAN-1'] }]));
  });

  it('keeps bulk selection on the checkbox affordance without opening the drawer', async () => {
    renderBoard();

    const checkbox = await screen.findByRole('checkbox', { name: 'Select PAN-1' }) as HTMLInputElement;
    fireEvent.click(checkbox);

    await waitFor(() => expect(checkbox.checked).toBe(true));
    expect(useDashboardStore.getState().drawer).toEqual({ issueId: null, tab: 'overview' });
  });
});

// PAN-6510: Work owns the project and search filters; the Board only reads them.
describe('KanbanBoard shared Work filters', () => {
  function boardIssue(identifier: string, title: string): Issue {
    return {
      id: identifier, identifier, title, status: 'Todo', state: 'todo', priority: 3, labels: [],
      url: `https://example.com/${identifier}`, createdAt: '2026-05-18T00:00:00.000Z', updatedAt: '2026-05-18T00:00:00.000Z',
    };
  }

  function renderBoard(props: Partial<ComponentProps<typeof KanbanBoard>> = {}) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <KanbanBoard {...props} />
        </DialogProvider>
      </QueryClientProvider>,
    );
  }

  beforeEach(() => {
    window.history.replaceState(null, '', '/work/board');
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = input.toString();
      if (url === '/api/registered-projects') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([
          { key: 'overdeck', name: 'Overdeck', path: '/p/overdeck', linearTeam: 'PAN' },
          { key: 'ops', name: 'Operations', path: '/p/ops', linearTeam: 'OPS' },
        ]) } as Response);
      }
      if (url === '/api/disk-alert') return Promise.resolve({ ok: true, json: () => Promise.resolve({ level: 'ok' }) } as Response);
      if (url === '/api/conversations/pending-input' || url === '/api/agent-requests' || url === '/api/conversations') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      }
      return Promise.resolve({ ok: true, text: () => Promise.resolve('{}'), json: () => Promise.resolve({ issues: [], workspaces: [] }) } as Response);
    }));
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      issuesRaw: [boardIssue('PAN-1', 'Fix the Board header'), boardIssue('PAN-2', 'Tidy the docs'), boardIssue('OPS-3', 'Rotate keys')],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders only the cards of the shared project', async () => {
    renderBoard({ project: 'ops' });

    expect(await screen.findByTestId('issue-card-OPS-3')).toBeInTheDocument();
    expect(screen.queryByTestId('issue-card-PAN-1')).toBeNull();
    expect(screen.queryByTestId('issue-card-PAN-2')).toBeNull();
  });

  it('renders only the cards whose id or title contains the query', async () => {
    renderBoard({ query: ' board ' });

    expect(await screen.findByTestId('issue-card-PAN-1')).toBeInTheDocument();
    expect(screen.queryByTestId('issue-card-PAN-2')).toBeNull();
    expect(screen.queryByTestId('issue-card-OPS-3')).toBeNull();
  });

  it('renders every card and no Projects row without filters', async () => {
    renderBoard();

    expect(await screen.findByTestId('issue-card-OPS-3')).toBeInTheDocument();
    expect(screen.getByTestId('issue-card-PAN-1')).toBeInTheDocument();
    expect(screen.queryByText('Projects:')).toBeNull();
  });

  // PAN-6511 (strip-work-filter.ac3): the Needs-you strip inside KanbanBoard
  // reads the same project/search filters as the columns.
  it('filters the Needs-you strip inside it by the shared project', async () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-1': {
          id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', role: 'work',
          pendingInputKinds: ['askUserQuestion'],
          pendingAskUserQuestion: { toolUseId: 'tool-pan-1', askedAt: '2026-12-05T10:00:00.000Z', questions: [{ question: 'Which way?', options: [{ label: 'Left' }, { label: 'Right' }] }] },
        },
        'agent-ops-3': {
          id: 'agent-ops-3', issueId: 'OPS-3', status: 'running', role: 'work',
          pendingInputKinds: ['askUserQuestion'],
          pendingAskUserQuestion: { toolUseId: 'tool-ops-3', askedAt: '2026-12-05T10:00:00.000Z', questions: [{ question: 'Rotate now?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderBoard({ project: 'ops' });

    expect(await screen.findByTestId('board-decision')).toBeInTheDocument();
    expect(screen.getAllByTestId('board-decision')).toHaveLength(1);
    expect(screen.getByText('Rotate now?')).toBeInTheDocument();
    expect(screen.queryByText('Which way?')).toBeNull();
  });
});

describe('KanbanBoard j/k card navigation', () => {
  function createBoardIssue(overrides: Partial<Issue> = {}): Issue {
    return {
      id: overrides.identifier ?? 'PAN-1',
      identifier: overrides.identifier ?? 'PAN-1',
      title: overrides.title ?? 'Board issue',
      status: overrides.status ?? 'Todo',
      state: overrides.state ?? 'todo',
      priority: overrides.priority ?? 3,
      labels: overrides.labels ?? [],
      url: `https://example.com/${overrides.identifier ?? 'PAN-1'}`,
      createdAt: '2026-05-18T00:00:00.000Z',
      updatedAt: '2026-05-18T00:00:00.000Z',
      ...overrides,
    };
  }

  function renderBoard(props: Partial<ComponentProps<typeof KanbanBoard>> = {}) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    return render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <KanbanBoard {...props} />
        </DialogProvider>
      </QueryClientProvider>,
    );
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = input.toString();
      if (url === '/api/registered-projects') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      }
      if (url === '/api/disk-alert') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ level: 'ok' }) } as Response);
      }
      if (url === '/api/conversations/pending-input' || url === '/api/agent-requests') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      }
      return Promise.resolve({
        ok: true,
        text: () => Promise.resolve('{}'),
        json: () => Promise.resolve({ issues: [], workspaces: [] }),
      } as Response);
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('moves j/k across columns and Enter opens the focused card', async () => {
    const onSelectIssue = vi.fn();
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      issuesRaw: [
        createBoardIssue({ identifier: 'PAN-1', title: 'First todo', status: 'Todo', state: 'todo' }),
        createBoardIssue({ identifier: 'PAN-2', title: 'Second todo', status: 'Todo', state: 'todo' }),
        createBoardIssue({ identifier: 'PAN-3', title: 'In progress', status: 'In Progress', state: 'in_progress' }),
      ],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderBoard({ selectedIssue: null, onSelectIssue });

    const card1 = await screen.findByTestId('issue-card-PAN-1');
    const card2 = await screen.findByTestId('issue-card-PAN-2');
    const card3 = await screen.findByTestId('issue-card-PAN-3');

    // Initial focus: j selects first board card.
    fireEvent.keyDown(document, { key: 'j' });
    await waitFor(() => expect(card1.className).toContain('ring-primary'));
    expect(card2.className).not.toContain('ring-primary');
    expect(card3.className).not.toContain('ring-primary');

    // j moves down within the Todo column.
    fireEvent.keyDown(document, { key: 'j' });
    await waitFor(() => expect(card2.className).toContain('ring-primary'));
    expect(card1.className).not.toContain('ring-primary');

    // j crosses from Todo to the first card of In Progress.
    fireEvent.keyDown(document, { key: 'j' });
    await waitFor(() => expect(card3.className).toContain('ring-primary'));
    expect(card2.className).not.toContain('ring-primary');

    // k crosses back to the last card of the previous non-empty column.
    fireEvent.keyDown(document, { key: 'k' });
    await waitFor(() => expect(card2.className).toContain('ring-primary'));

    // Enter opens the focused card.
    fireEvent.keyDown(document, { key: 'Enter' });
    await waitFor(() => expect(onSelectIssue).toHaveBeenCalledWith('PAN-2'));
  });

  it('does not move focus when keyboardShortcutsDisabled is true', async () => {
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      issuesRaw: [createBoardIssue({ identifier: 'PAN-1' })],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderBoard({ selectedIssue: null, onSelectIssue: vi.fn(), keyboardShortcutsDisabled: true });

    fireEvent.keyDown(document, { key: 'j' });

    const card = await screen.findByTestId('issue-card-PAN-1');
    expect(card.className).not.toContain('ring-primary');
  });
});

const READY_DERIVED: DerivedIssueState = {
  issueId: 'TEST-123',
  state: 'ready',
  pr: { url: 'https://example.com/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
};

const CHANGES_REQUESTED_DERIVED: DerivedIssueState = {
  issueId: 'TEST-123',
  state: 'changes-requested',
  pr: { url: 'https://example.com/pr/1', number: 1, reviewState: 'changes-requested', checks: 'green', mergeable: true },
};

const WORKING_DERIVED: DerivedIssueState = { issueId: 'TEST-123', state: 'working' };

const WORK_PANE: BackendPane = {
  id: 'pane-test-123-work',
  issue: 'TEST-123',
  role: 'work',
  harness: 'claude-code',
  model: 'claude-opus-5',
  state: 'working',
};

describe('IssueCard', () => {
  const createMockIssue = (overrides: Partial<Issue> = {}): Issue => ({
    id: 'issue-1',
    identifier: 'TEST-123',
    title: 'Test Issue',
    description: '',
    status: 'In Progress',
    priority: 3,
    labels: [],
    url: 'https://test.com/TEST-123',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    project: {
      id: 'proj-1',
      name: 'Test Project',
      color: '#000',
      icon: 'test',
    },
    source: 'github',
    ...overrides,
  });

  const createMockAgent = (overrides: Partial<Agent> = {}): Agent => ({
    id: 'planning-test-123',
    issueId: 'TEST-123',
    runtime: 'claude-code',
    model: 'test-model',
    status: 'healthy',
    startedAt: new Date().toISOString(),
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  });

  beforeEach(() => {
    useDashboardStore.setState({
      issuesRaw: [],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith('/api/dashboard/session')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ csrfToken: 'test-csrf-token' }) } as Response);
      }
      if (url === '/api/settings' && init?.method === 'PUT') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true }) } as Response);
      }
      if (url === '/api/settings') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ tts: { mutedIssues: [] } }) } as Response);
      }
      if (url === '/api/settings/available-models') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as Response);
      }
      return Promise.resolve({ ok: true, text: () => Promise.resolve('{}'), json: () => Promise.resolve({}) } as Response);
    }) as unknown as typeof fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderIssueCard(props: Partial<ComponentProps<typeof IssueCard>> = {}) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const defaultProps: ComponentProps<typeof IssueCard> = {
      issue: createMockIssue(),
      standing: null,
      isSelected: false,
      onSelect: vi.fn(),
      onPlan: vi.fn(),
      workspace: { exists: false, issueId: 'TEST-123' },
      ...props,
    };
    const cardAgents = [
      defaultProps.workAgent,
      ...(defaultProps.workAgents ?? []),
      defaultProps.planningAgent,
      ...(defaultProps.specialists ?? []),
    ].filter((agent): agent is Agent => !!agent);
    const { derivedIssueStateByIssueId, backendPanesById } = useDashboardStore.getState();
    useDashboardStore.setState({
      issuesRaw: [defaultProps.issue],
      agentsById: Object.fromEntries(cardAgents.map((agent) => [agent.id, agent])),
      derivedIssueStateByIssueId,
      backendPanesById,
    } as Parameters<typeof useDashboardStore.setState>[0]);

    const result = render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <IssueCard {...defaultProps} />
        </DialogProvider>
      </QueryClientProvider>,
    );

    return { ...defaultProps, queryClient, ...result };
  }

  function boardActionRow() {
    const row = screen.getByTestId('issue-card-TEST-123').querySelector('[data-component="board-card-action-row"]');
    expect(row).toBeInTheDocument();
    return row as HTMLElement;
  }

  function inlineBoardActionIds() {
    // PAN-6446: happy-dom reports (hover: hover), so a non-pinned card mounts
    // its action menu on first hover.
    fireEvent.pointerEnter(screen.getByTestId('issue-card-TEST-123'));
    return Array.from(boardActionRow().querySelectorAll('button[data-testid^="issue-action-"]'))
      .map((button) => button.getAttribute('data-testid'))
      .filter((testId) => testId !== 'issue-action-overflow-button');
  }

  it('renders queued board cards without legacy launch controls', () => {
    renderIssueCard({
      issue: createMockIssue({ status: 'Todo' }),
    });

    expect(screen.getByText('Not started')).toBeInTheDocument();
    expect(screen.queryByTestId('action-auto-plan-TEST-123')).not.toBeInTheDocument();
    expect(screen.queryByTestId('card-start-agent-TEST-123')).not.toBeInTheDocument();
  });

  it('renders a hover-revealed primary-strip action row on ordinary Board cards', () => {
    renderIssueCard({
      issue: createMockIssue({ status: 'Todo' }),
    });

    const row = boardActionRow();
    expect(row).toHaveAttribute('data-visible-mode', 'hover');
    expect(row).toHaveClass('border-t', 'border-border');
    expect(row.className).toContain('group-hover:opacity-100');
    // PAN-6446: on a hover device the menu mounts on first hover.
    expect(screen.queryByTestId('issue-action-overflow-button')).not.toBeInTheDocument();
    fireEvent.pointerEnter(screen.getByTestId('issue-card-TEST-123'));
    expect(screen.getByTestId('issue-action-overflow-button')).toBeInTheDocument();
  });

  it('pins the Board action row when the issue has a running agent or pending action state', () => {
    const { unmount } = renderIssueCard({
      workAgent: createMockAgent({ id: 'agent-test-123', role: 'work', status: 'running' }),
    });
    expect(boardActionRow()).toHaveAttribute('data-visible-mode', 'pinned');

    unmount();
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'TEST-123': READY_DERIVED },
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderIssueCard({
      issue: createMockIssue({ status: 'In Review', state: 'in_review' }),
    });
    expect(boardActionRow()).toHaveAttribute('data-visible-mode', 'pinned');
  });

  it('routes paused-agent Unpause through the primary-strip registry overflow', async () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'TEST-123': WORKING_DERIVED },
      backendPanesById: { [WORK_PANE.id]: WORK_PANE },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    const { queryClient } = renderIssueCard({
      workAgent: createMockAgent({
        id: 'agent-test-123',
        role: 'work',
        status: 'running',
        paused: true,
        pausedReason: 'Operator pause',
      }),
    });
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');

    expect(screen.getByTestId('card-paused-TEST-123')).toHaveTextContent('Paused');
    expect(screen.queryByTestId('card-unpause-TEST-123')).not.toBeInTheDocument();
    expect(inlineBoardActionIds()).toEqual([
      'issue-action-tell',
      'issue-action-doneWork',
    ]);
    expect(screen.getByTestId('issue-action-overflow-button')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    // PAN-4198: Let agent continue sits in Actions, not behind Danger.
    fireEvent.click(await screen.findByTestId('issue-action-unpause'));

    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        '/api/agents/agent-test-123/unpause',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    await waitFor(() => {
      // PAN-3911 routes this through toastPauseOutcome, which always passes an
      // options argument (undefined when there is no description).
      expect(toast.success).toHaveBeenCalledWith('TEST-123 unpaused', undefined);
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['issues'] });
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['agents'] });
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['review-status'] });
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['agent-session'] });
    });
  });

  it('surfaces the derived attention signal as a badge on the Board card', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'TEST-123': { ...WORKING_DERIVED, attention: 'stuck' },
      },
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderIssueCard({
      workAgent: createMockAgent({ id: 'agent-test-123', role: 'work', status: 'stopped' }),
    });

    expect(screen.getByTestId('card-attention-TEST-123')).toHaveTextContent('Stuck');
  });

  it('shows no attention badge when the derived state carries none', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'TEST-123': WORKING_DERIVED },
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderIssueCard({
      workAgent: createMockAgent({ id: 'agent-test-123', role: 'work', status: 'stopped' }),
    });

    expect(screen.queryByTestId('card-attention-TEST-123')).toBeNull();
  });

  it.each<[string, DerivedIssueState, string]>([
    ['works', WORKING_DERIVED, 'Building'],
    ['asks', { ...WORKING_DERIVED, attention: 'needs-you' }, 'Needs you'],
  ])('a card whose agent %s says the word once and has no badge for it (PAN-8028)', (_name, state, word) => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'TEST-123': state },
      backendPanesById: { [WORK_PANE.id]: WORK_PANE },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderIssueCard({
      issue: createMockIssue({ status: 'In Progress', state: 'in_progress', hasPlan: true, hasBeads: true }),
      workAgent: createMockAgent({
        id: 'agent-test-123', role: 'work', status: 'running',
        ...(state.attention ? { hasPendingQuestion: true, pendingQuestionCount: 1 } : {}),
      }),
    });

    const card = screen.getByTestId('issue-card-TEST-123');
    expect(within(card).getAllByText(word)).toHaveLength(1);
    expect(card.querySelector('[data-component="verb-badge"]')).toBeNull();
    expect(card).not.toHaveTextContent('WORK RUNNING');
  });

  it('a merged card says it once: the word stays, the label of that name does not show (PAN-8028)', () => {
    const show = (state: DerivedIssueState) => {
      useDashboardStore.setState({ derivedIssueStateByIssueId: { 'TEST-123': state }, backendPanesById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
      renderIssueCard({ issue: createMockIssue({ status: 'In Progress', state: 'in_progress', labels: ['merged', 'enhancement'] }) });
      return within(screen.getByTestId('issue-card-TEST-123'));
    };
    const merged = show({ issueId: 'TEST-123', state: 'merged' });
    expect(merged.getAllByText(/^merged/i)).toHaveLength(1);
    expect(merged.getByText('enhancement')).toBeInTheDocument();
    cleanup();
    // Opened again: the word is another one, so the label is news.
    expect(show(WORKING_DERIVED).getByText('merged')).toBeInTheDocument();
  });

  it('opens the primary-strip Board action overflow menu on right-click', async () => {
    renderIssueCard({
      issue: createMockIssue({ status: 'Todo' }),
    });

    const card = screen.getByTestId('issue-card-TEST-123');
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    const allowedDefault = card.dispatchEvent(event);

    expect(allowedDefault).toBe(false);
    await waitFor(() => expect(screen.getByTestId('issue-action-overflow-menu')).toBeInTheDocument());
    expect(screen.getAllByTestId('issue-action-plan').length).toBeGreaterThan(0);
  });

  it('snapshots inline Board action sets for representative phases', () => {
    const actionSets: Record<string, (string | null)[]> = {};

    renderIssueCard({
      issue: createMockIssue({ status: 'Todo' }),
    });
    actionSets.QUEUED_FOR_PLAN = inlineBoardActionIds();
    cleanup();

    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'TEST-123': WORKING_DERIVED },
      backendPanesById: { [WORK_PANE.id]: WORK_PANE },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderIssueCard({
      workAgent: createMockAgent({ id: 'agent-test-123', role: 'work', status: 'running' }),
    });
    actionSets.WORK_RUNNING = inlineBoardActionIds();
    cleanup();

    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'TEST-123': CHANGES_REQUESTED_DERIVED },
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderIssueCard({
      issue: createMockIssue({ status: 'In Review', state: 'in_review', workspacePath: '/tmp/test-123' }),
    });
    actionSets.CHANGES_REQUESTED = inlineBoardActionIds();
    cleanup();

    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'TEST-123': READY_DERIVED },
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderIssueCard({
      issue: createMockIssue({ status: 'In Review', state: 'in_review' }),
    });
    actionSets.READY_TO_MERGE = inlineBoardActionIds();

    expect(actionSets).toMatchInlineSnapshot(`
      {
        "CHANGES_REQUESTED": [
          "issue-action-resumeSession",
          "issue-action-restartAgent",
        ],
        "QUEUED_FOR_PLAN": [
          "issue-action-plan",
          "issue-action-startAgent",
        ],
        "READY_TO_MERGE": [
          "issue-action-merge",
          "issue-action-viewPr",
        ],
        "WORK_RUNNING": [
          "issue-action-tell",
          "issue-action-doneWork",
        ],
      }
    `);
  });

  it('does not render Board card launch controls after planning completes', () => {
    renderIssueCard({
      issue: createMockIssue({ status: 'Todo', hasPlan: true, hasTasks: true }),
      planningState: { hasPlan: true, hasTasks: true, planningComplete: true },
    });

    expect(screen.queryByTestId('card-start-agent-TEST-123')).not.toBeInTheDocument();
    expect(screen.queryByTestId('card-auto-start-agent-TEST-123')).not.toBeInTheDocument();
    expect(screen.queryByText('Agent model')).not.toBeInTheDocument();
  });

  it('selects the issue when the shared board card is clicked', () => {
    const onSelect = vi.fn();
    renderIssueCard({ onSelect });

    expect(screen.queryByTestId('card-tts-mute-TEST-123')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('issue-card-TEST-123'));

    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('marks unhealthy workspace stack state on the shared card primitive', () => {
    renderIssueCard({
      workspace: {
        exists: true,
        issueId: 'TEST-123',
        stackHealth: {
          healthy: false,
          reasons: ['test-stack-server stuck Created for 120s'],
          lastObserved: new Date().toISOString(),
        },
      },
    });

    const card = screen.getByTestId('issue-card-TEST-123');
    expect(card).toHaveAttribute('data-stuck-card', 'true');
    expect(card).toHaveClass('border-destructive/60', 'bg-destructive/10');
  });

  it('opens the drawer from the shared card instead of legacy planning input controls', () => {
    const onSelect = vi.fn();
    const onPlan = vi.fn();
    renderIssueCard({
      onSelect,
      onPlan,
      planningAgent: createMockAgent({
        hasPendingQuestion: true,
        pendingQuestionCount: 1,
        pendingQuestionPrompt: 'Planning finalized — click Done in the dashboard',
        pendingQuestionReason: 'planning_done',
        agentPhase: 'planning',
      }),
    });

    expect(screen.queryByTestId('card-input-TEST-123')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('issue-card-TEST-123'));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onPlan).not.toHaveBeenCalled();
  });

  it('renders Tasks N/M progress row when taskCounts is present', () => {
    renderIssueCard({
      issue: createMockIssue({ taskCounts: { completed: 7, total: 12 } }),
    });

    expect(screen.getByText('Tasks 7/12')).toBeInTheDocument();
    const taskProgress = screen.getByTestId('issue-card-TEST-123').querySelector('[data-component="task-progress"]');
    expect(taskProgress).toBeInTheDocument();
    expect(taskProgress).toHaveAttribute('data-progress', '7');
  });

  it('hides task progress row when taskCounts is null', () => {
    renderIssueCard({
      issue: createMockIssue({ taskCounts: null }),
    });

    expect(screen.queryByText(/Tasks \d+\/\d+/)).not.toBeInTheDocument();
  });

  it('renders agent foot with name, sub, runtime and avatar for active agent', () => {
    renderIssueCard({
      workAgent: createMockAgent({ id: 'agent-test-123', model: 'claude-sonnet-4-6' }),
    });

    const card = screen.getByTestId('issue-card-TEST-123');
    expect(card).toHaveTextContent('agent-test-123');
    expect(card).toHaveTextContent('Sonnet 4.6');
    expect(card.querySelector('[class*="rounded-full"][class*="grid"]')).toBeInTheDocument();
  });

  it('renders empty agent foot with no agent and tracker ref when no agent is active', () => {
    renderIssueCard({
      issue: createMockIssue({ source: 'github' }),
      workAgent: undefined,
    });

    expect(screen.getByText('no agent')).toBeInTheDocument();
    expect(screen.getByText('GitHub TEST-123')).toBeInTheDocument();
  });

  it('renders cost overlay when totalCost is greater than 0', () => {
    renderIssueCard({
      cost: { issueId: 'TEST-123', totalCost: 5.5, tokenCount: 1000, sessionCount: 1 },
    });

    expect(screen.getByTestId('card-cost-TEST-123')).toBeInTheDocument();
  });

  it('uses success tokens for merge-ready cards', () => {
    renderIssueCard({
      issue: createMockIssue({ status: 'In Review' }),
      // The board computes mergeReadyCard from the derived issue state; this
      // test is about the primitive's styling, so render it directly.
    });

    // Render the primitive directly for a focused styling test
    const { container } = render(
      <IssueCardPrimitive issueId="TEST-123" priority={3} mergeReadyCard={true}>
        <div>content</div>
      </IssueCardPrimitive>,
    );

    const card = container.querySelector('[data-merge-ready-card="true"]');
    expect(card).toHaveClass('badge-border-success', 'bg-success/10');
    expect(card).not.toHaveClass('border-warning/60', 'bg-warning/10');
  });
});

describe('groupByCanceledType', () => {
  const createMockIssue = (id: string, status: string): Issue => ({
    id,
    identifier: `TEST-${id}`,
    title: `Test Issue ${id}`,
    description: '',
    status,
    priority: 3,
    labels: [],
    url: `https://test.com/${id}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    project: {
      id: 'proj-1',
      name: 'Test Project',
      color: '#000',
      icon: 'test',
    },
    source: 'github',
  });

  it('should group canceled status into Canceled group', () => {
    const issues: Issue[] = [
      createMockIssue('1', 'canceled'),
      createMockIssue('2', 'Canceled'),
      createMockIssue('3', 'cancelled'),
      createMockIssue('4', 'Cancelled'),
    ];

    const result = groupByCanceledType(issues);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('Canceled');
    expect(result[0].issues).toHaveLength(4);
  });

  it('should group duplicate status into Duplicate group', () => {
    const issues: Issue[] = [
      createMockIssue('1', 'duplicate'),
      createMockIssue('2', 'Duplicate'),
    ];

    const result = groupByCanceledType(issues);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('Duplicate');
    expect(result[0].issues).toHaveLength(2);
  });

  it("should group won't do/wontfix status into Won't Do group", () => {
    const issues: Issue[] = [
      createMockIssue('1', "won't do"),
      createMockIssue('2', "Won't Do"),
      createMockIssue('3', 'wontfix'),
      createMockIssue('4', 'WontFix'),
    ];

    const result = groupByCanceledType(issues);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("Won't Do");
    expect(result[0].issues).toHaveLength(4);
  });

  it('should group unknown canceled status into Other group', () => {
    const issues: Issue[] = [
      createMockIssue('1', 'some-unknown-status'),
      createMockIssue('2', 'invalid'),
    ];

    const result = groupByCanceledType(issues);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('Other');
    expect(result[0].issues).toHaveLength(2);
  });

  it('should filter out empty groups', () => {
    const issues: Issue[] = [
      createMockIssue('1', 'canceled'),
      createMockIssue('2', 'duplicate'),
    ];

    const result = groupByCanceledType(issues);

    // Should only have Canceled and Duplicate groups, no Won't Do or Other
    expect(result).toHaveLength(2);
    expect(result.map(g => g.name)).toContain('Canceled');
    expect(result.map(g => g.name)).toContain('Duplicate');
    expect(result.map(g => g.name)).not.toContain("Won't Do");
    expect(result.map(g => g.name)).not.toContain('Other');
  });

  it('should handle empty issues array', () => {
    const result = groupByCanceledType([]);
    expect(result).toHaveLength(0);
  });

  it('should group mixed canceled types correctly', () => {
    const issues: Issue[] = [
      createMockIssue('1', 'canceled'),
      createMockIssue('2', 'canceled'),
      createMockIssue('3', 'duplicate'),
      createMockIssue('4', "won't do"),
      createMockIssue('5', "won't do"),
      createMockIssue('6', "won't do"),
      createMockIssue('7', 'unknown-status'),
    ];

    const result = groupByCanceledType(issues);

    expect(result).toHaveLength(4);

    const canceledGroup = result.find(g => g.name === 'Canceled');
    const duplicateGroup = result.find(g => g.name === 'Duplicate');
    const wontDoGroup = result.find(g => g.name === "Won't Do");
    const otherGroup = result.find(g => g.name === 'Other');

    expect(canceledGroup?.issues).toHaveLength(2);
    expect(duplicateGroup?.issues).toHaveLength(1);
    expect(wontDoGroup?.issues).toHaveLength(3);
    expect(otherGroup?.issues).toHaveLength(1);
  });

  it('should return groups in consistent order', () => {
    const issues: Issue[] = [
      createMockIssue('1', 'other-status'),
      createMockIssue('2', "won't do"),
      createMockIssue('3', 'duplicate'),
      createMockIssue('4', 'canceled'),
    ];

    const result = groupByCanceledType(issues);

    // Order should be: Canceled, Duplicate, Won't Do, Other
    expect(result[0].name).toBe('Canceled');
    expect(result[1].name).toBe('Duplicate');
    expect(result[2].name).toBe("Won't Do");
    expect(result[3].name).toBe('Other');
  });
});

// ─── FeatureCard ──────────────────────────────────────────────────────────────

describe('FeatureCard', () => {
  const createMockFeature = (overrides: Partial<Issue> = {}): Issue => ({
    id: 'feature-1',
    identifier: 'F123',
    title: 'Test Feature',
    description: 'A test feature',
    status: 'In Progress',
    priority: 3,
    labels: [],
    url: 'https://rally.com/F123',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    project: {
      id: 'proj-1',
      name: 'Test Project',
      color: '#000',
      icon: 'test',
    },
    source: 'rally',
    ...overrides,
  });

  it('renders Plan button when feature is not done', () => {
    const feature = createMockFeature();
    render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
        onPlan={vi.fn()}
      />
    );
    expect(screen.getByTestId('action-plan-F123')).toBeDefined();
    expect(screen.getByText('Plan')).toBeDefined();
  });

  it('renders See Plan button when planned label exists', () => {
    const feature = createMockFeature({ labels: ['planned'] });
    render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
        onPlan={vi.fn()}
      />
    );
    expect(screen.getByText('See Plan')).toBeDefined();
  });

  it('renders See Plan button when hasPlan is true', () => {
    const feature = createMockFeature({ hasPlan: true });
    render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
        onPlan={vi.fn()}
      />
    );
    expect(screen.getByText('See Plan')).toBeDefined();
  });

  it('renders Tasks button when feature has tasks', () => {
    const feature = createMockFeature({ hasTasks: true });
    render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
        onViewTasks={vi.fn()}
      />
    );
    expect(screen.getByTestId('action-tasks-F123')).toBeDefined();
    expect(screen.getByText('Tasks')).toBeDefined();
  });

  it('renders xBRIEF button when feature has a plan', () => {
    const feature = createMockFeature({ hasPlan: true });
    render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
        onViewXBrief={vi.fn()}
      />
    );
    expect(screen.getByTestId('action-xbrief-F123')).toBeDefined();
    expect(screen.getByText('xBRIEF')).toBeDefined();
  });

  it('hides Plan button when feature is done', () => {
    const feature = createMockFeature({ status: 'Done' });
    render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
      />
    );
    expect(screen.queryByTestId('action-plan-F123')).toBeNull();
  });

  it('calls onPlan when Plan button is clicked', () => {
    const onPlan = vi.fn();
    const feature = createMockFeature();
    render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
        onPlan={onPlan}
      />
    );
    fireEvent.click(screen.getByTestId('action-plan-F123'));
    expect(onPlan).toHaveBeenCalled();
  });

  it('calls onViewTasks when Tasks button is clicked', () => {
    const onViewTasks = vi.fn();
    const feature = createMockFeature({ hasTasks: true });
    render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
        onViewTasks={onViewTasks}
      />
    );
    fireEvent.click(screen.getByTestId('action-tasks-F123'));
    expect(onViewTasks).toHaveBeenCalled();
  });

  it('applies selection ring when isSelected is true', () => {
    const feature = createMockFeature();
    const { container } = render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
        isSelected={true}
      />
    );
    const card = container.querySelector('.ring-2');
    expect(card).toBeTruthy();
  });

  it('does not apply selection ring when isSelected is false', () => {
    const feature = createMockFeature();
    const { container } = render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
        isSelected={false}
      />
    );
    const card = container.querySelector('.ring-2');
    expect(card).toBeFalsy();
  });

  it('calls onSelect when clicking the title/content area', () => {
    const onSelect = vi.fn();
    const onToggle = vi.fn();
    const feature = createMockFeature();
    const { container } = render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={onToggle}
        onSelect={onSelect}
      />
    );
    // Click on the content div (title area)
    const contentDiv = container.querySelector('.flex-1.min-w-0');
    expect(contentDiv).toBeTruthy();
    fireEvent.click(contentDiv!);
    expect(onSelect).toHaveBeenCalled();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('calls onToggle but not onSelect when clicking the chevron', () => {
    const onSelect = vi.fn();
    const onToggle = vi.fn();
    const feature = createMockFeature();
    const { container } = render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={onToggle}
        onSelect={onSelect}
      />
    );
    const chevronDiv = container.querySelector('[class*="shrink-0"]');
    expect(chevronDiv).toBeTruthy();
    fireEvent.click(chevronDiv!);
    expect(onToggle).toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('does NOT render Start Agent button', () => {
    const feature = createMockFeature();
    render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
      />
    );
    expect(screen.queryByText(/Start Agent/i)).toBeNull();
  });

  it('shows Plan button when derivedStatus is in_progress but status is Todo', () => {
    const feature = createMockFeature({ status: 'Todo', derivedStatus: 'in_progress' });
    render(
      <FeatureCard
        feature={feature}
        childCount={2}
        isExpanded={false}
        onToggle={vi.fn()}
        onPlan={vi.fn()}
      />
    );
    expect(screen.getByTestId('action-plan-F123')).toBeDefined();
  });
});

// ─── CompactChildCard ─────────────────────────────────────────────────────────

describe('CompactChildCard', () => {
  const createMockChild = (overrides: Partial<Issue> = {}): Issue => ({
    id: 'child-1',
    identifier: 'US100',
    title: 'Child Story',
    description: '',
    status: 'In Progress',
    priority: 3,
    labels: [],
    url: 'https://rally.com/US100',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    project: {
      id: 'proj-1',
      name: 'Test Project',
      color: '#000',
      icon: 'test',
    },
    source: 'rally',
    ...overrides,
  });

  it('renders child identifier and title', () => {
    const child = createMockChild();
    render(<CompactChildCard issue={child} agents={[]} />);
    expect(screen.getByText('US100')).toBeDefined();
    expect(screen.getByText('Child Story')).toBeDefined();
  });

  it('calls onSelect when clicked', () => {
    const onSelect = vi.fn();
    const child = createMockChild();
    const { container } = render(<CompactChildCard issue={child} agents={[]} onSelect={onSelect} />);
    fireEvent.click(container.firstChild!);
    expect(onSelect).toHaveBeenCalled();
  });

  it('does not call onSelect when clicking the identifier link', () => {
    const onSelect = vi.fn();
    const child = createMockChild();
    render(<CompactChildCard issue={child} agents={[]} onSelect={onSelect} />);
    const link = screen.getByText('US100');
    link.addEventListener('click', (event) => event.preventDefault(), { once: true });
    fireEvent.click(link);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('applies selected primitive state when isSelected is true', () => {
    const child = createMockChild();
    const { container } = render(<CompactChildCard issue={child} agents={[]} isSelected={true} />);
    const el = container.querySelector('[data-component="issue-card"]');
    expect(el).toHaveClass('ring-2', '[--tw-ring-color:var(--selection-rail,rgb(59_130_246_/_0.5))]');
  });

  it('does not apply selected primitive state when isSelected is false', () => {
    const child = createMockChild();
    const { container } = render(<CompactChildCard issue={child} agents={[]} isSelected={false} />);
    const el = container.querySelector('[data-component="issue-card"]');
    expect(el).not.toHaveClass('ring-2', '[--tw-ring-color:var(--selection-rail,rgb(59_130_246_/_0.5))]');
  });

  it('shows agent pulse dot when agent is running', () => {
    const child = createMockChild();
    const agents: Agent[] = [{
      id: 'agent-1',
      issueId: 'US100',
      runtime: 'claude-code',
      model: 'test',
      status: 'healthy',
      startedAt: new Date().toISOString(),
      consecutiveFailures: 0,
      killCount: 0,
    }];
    render(<CompactChildCard issue={child} agents={agents} />);
    expect(screen.getByTitle('Agent running')).toBeDefined();
  });
});

describe('DroppableColumn', () => {
  beforeEach(() => {
    mockUseDroppable.mockReturnValue({ isOver: false, setNodeRef: vi.fn() });
  });

  afterEach(() => {
    mockUseDroppable.mockClear();
  });

  it('applies blocked styles when dragging over a different column', () => {
    mockUseDroppable.mockReturnValue({ isOver: true, setNodeRef: vi.fn() });
    const { container } = render(
      <DroppableColumn status="in_progress" activeDragStatus="done">
        <div>content</div>
      </DroppableColumn>,
    );
    const el = container.firstChild as HTMLElement;
    expect(el.className).toContain('cursor-not-allowed');
    expect(el.className).toContain('opacity-60');
    expect(el.className).not.toContain('outline-primary/40');
  });

  it('applies outline when dragging over a valid drop target', () => {
    mockUseDroppable.mockReturnValue({ isOver: true, setNodeRef: vi.fn() });
    const { container } = render(
      <DroppableColumn status="in_progress" activeDragStatus="in_progress">
        <div>content</div>
      </DroppableColumn>,
    );
    const el = container.firstChild as HTMLElement;
    expect(el.className).toContain('outline-primary/40');
    expect(el.className).not.toContain('cursor-not-allowed');
    expect(el.className).not.toContain('opacity-60');
  });

  it('applies no hover styles when not dragging over', () => {
    mockUseDroppable.mockReturnValue({ isOver: false, setNodeRef: vi.fn() });
    const { container } = render(
      <DroppableColumn status="in_progress" activeDragStatus="done">
        <div>content</div>
      </DroppableColumn>,
    );
    const el = container.firstChild as HTMLElement;
    expect(el.className).not.toContain('outline-primary/40');
    expect(el.className).not.toContain('cursor-not-allowed');
    expect(el.className).not.toContain('opacity-60');
  });
});
