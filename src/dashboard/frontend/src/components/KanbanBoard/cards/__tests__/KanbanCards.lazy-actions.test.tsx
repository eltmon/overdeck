import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../../DialogProvider';
import { useDashboardStore } from '../../../../lib/store';
import { useMenuOpen } from '../../../../lib/menuOpenState';
import type { Agent, Issue } from '../../../../types';
import { IssueCard } from '../KanbanCards';

// The always-visible Start/Resume chip (StartAgentCta) still mounts
// useIssueActions on every card; the operator kept it visible (PAN-6446,
// od-7bc483c2). Tests that measure the action row alone stub it out.
const chip = vi.hoisted(() => ({ stub: false }));
vi.mock('../../../issue-view', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../issue-view')>();
  return {
    ...real,
    StartAgentCta: (props: Parameters<typeof real.StartAgentCta>[0]) => (chip.stub ? null : real.StartAgentCta(props)),
  };
});

function issue(n: number): Issue {
  return {
    id: `issue-${n}`,
    identifier: `TEST-${n}`,
    title: `Issue ${n}`,
    status: 'Todo',
    priority: 2,
    labels: [],
    url: `https://example.test/TEST-${n}`,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    project: { id: 'p', name: 'Test', color: '#888888' },
  } as Issue;
}

function agent(n: number, status: Agent['status']): Agent {
  return {
    id: `agent-test-${n}`,
    issueId: `TEST-${n}`,
    runtime: 'claude-code',
    model: 'test-model',
    status,
    role: 'work',
    startedAt: '2026-12-01T00:00:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
  } as Agent;
}

function mockHover(canHover: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
    matches: query === '(hover: hover)' ? canHover : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }) as unknown as MediaQueryList);
}

function renderCards(cards: Array<{ issue: Issue; workAgent?: Agent }>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        {cards.map(({ issue: item, workAgent }) => (
          <IssueCard key={item.id} issue={item} workAgent={workAgent} standing={null} isSelected={false} onSelect={() => {}} />
        ))}
      </DialogProvider>
    </QueryClientProvider>,
  );
}

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes('/has-session')) return Response.json({ lifecycle: { canResumeSession: false } });
  if (url.includes('/api/orders')) return Response.json([]);
  return Response.json({});
});

function actionRequests() {
  return fetchMock.mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.includes('/has-session') || url.includes('/api/orders'));
}

describe('Kanban card lazy action menus (PAN-6446)', () => {
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    const agents = Array.from({ length: 10 }, (_, i) => agent(i + 1, 'stopped'));
    useDashboardStore.setState({
      issuesRaw: Array.from({ length: 10 }, (_, i) => issue(i + 1)),
      agentsById: Object.fromEntries(agents.map((a) => [a.id, a])),
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    chip.stub = false;
    cleanup();
    useMenuOpen.setState({ openMenuKey: null });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('mounts no action menu and sends no action-row requests for unhovered cards on a hover device', async () => {
    chip.stub = true;
    mockHover(true);
    renderCards(Array.from({ length: 10 }, (_, i) => ({ issue: issue(i + 1) })));

    expect(screen.queryAllByTestId('issue-action-menu')).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(actionRequests()).toEqual([]);
  });

  it('mounts the menu on pointer enter and opens the overflow on right-click', async () => {
    mockHover(true);
    renderCards([{ issue: issue(1) }, { issue: issue(2) }]);

    const first = screen.getByTestId('issue-card-TEST-1');
    fireEvent.pointerEnter(first);
    expect(within(first).getByTestId('issue-action-menu')).toBeInTheDocument();
    expect(within(screen.getByTestId('issue-card-TEST-2')).queryByTestId('issue-action-menu')).toBeNull();
    await waitFor(() => expect(actionRequests().some((url) => url.includes('/has-session'))).toBe(true));

    const second = screen.getByTestId('issue-card-TEST-2');
    const allowedDefault = second.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(allowedDefault).toBe(false);
    await waitFor(() => expect(screen.getByTestId('issue-action-overflow-menu')).toBeInTheDocument());
  });

  it('mounts the menu of a pinned (running) card at once', () => {
    mockHover(true);
    renderCards([{ issue: issue(1), workAgent: agent(1, 'running') }]);

    expect(screen.getByTestId('issue-action-menu')).toBeInTheDocument();
  });

  it('mounts the menu at once on a device that cannot hover', () => {
    mockHover(false);
    renderCards([{ issue: issue(1) }]);

    expect(screen.getByTestId('issue-action-menu')).toBeInTheDocument();
  });
});
