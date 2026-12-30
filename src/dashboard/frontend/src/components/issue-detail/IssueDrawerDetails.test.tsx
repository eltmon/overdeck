import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const wsTransportMock = vi.hoisted(() => ({
  subscribe: vi.fn(() => vi.fn()),
  request: vi.fn(),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

// The current review run's sessions, as the server filters them (PAN-5939).
const useReviewSessionsMock = vi.hoisted(() => vi.fn((): unknown[] => []));
vi.mock('./useReviewSessions', () => ({
  useReviewSessions: (...args: unknown[]) => useReviewSessionsMock(...args),
}));
const reviewSession = (type: 'review' | 'reviewer', role?: string) => ({
  type,
  ...(role ? { role } : {}),
  sessionId: role ? `agent-pan-1-review-${role}` : 'agent-pan-1-review',
  model: 'sonnet',
  status: 'running',
  presence: 'active',
  startedAt: '2026-05-22T00:00:00.000Z',
});

vi.mock('../../lib/wsTransport', () => ({
  getTransport: () => wsTransportMock,
  dashboardMutationJsonHeaders: wsTransportMock.dashboardMutationJsonHeaders,
}));
// The live stream needs a server; these tests read the messages over HTTP.
vi.mock('../chat/useConversationMessagesStream', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../chat/useConversationMessagesStream')>()),
  useConversationMessagesStream: () => ({ enabled: false, receivedFirstPayload: false }),
}));
vi.mock('../issue-view/VerificationGates', () => ({ VerificationGates: () => <div data-testid="mock-gates" /> }));
vi.mock('../issue-view/ActiveAgentPanel', () => ({ ActiveAgentPanel: () => <div data-testid="mock-active-agent" /> }));
// It has its own tests; here only its place and its stage matter.
vi.mock('../backlog/WhyItWaits', () => ({
  WhyItWaits: ({ issueId, stage }: { issueId: string; stage: string }) => <section data-testid="why-it-waits"><h3>Why it waits</h3>{issueId} {stage}</section>,
}));
vi.mock('../CommandDeck/UatEnvironmentPanel', () => ({ UatEnvironmentPanel: () => <div data-testid="mock-uat" /> }));
vi.mock('../PanOpenInPicker', () => ({ PanOpenInPicker: () => <div /> }));
vi.mock('../IssueActionMenu/useIssueActions', () => ({
  useIssueActions: () => ({ all: [], state: { hasPlan: true } }),
}));
const useSharedTickMock = vi.fn(() => new Date('2026-05-22T00:00:00.000Z'));
vi.mock('../../lib/useSharedTick', () => ({
  useSharedTick: (...args: unknown[]) => useSharedTickMock(...args),
}));
const useIssueCostsQueryMock = vi.fn(() => ({ data: undefined }));
const usePrQueryMock = vi.fn(() => ({ data: undefined }));
vi.mock('../CommandDeck/ZoneCOverviewTabs/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../CommandDeck/ZoneCOverviewTabs/queries')>()),
  useIssueCostsQuery: (...args: unknown[]) => useIssueCostsQueryMock(...args),
  usePrQuery: (...args: unknown[]) => usePrQueryMock(...args),
}));
vi.mock('../CommandDeck/ZoneCOverviewTabs/CostsTab', () => ({ CostsTab: () => <div data-testid="mock-costs-tab" /> }));
vi.mock('../deft/DeftSubagentRows', () => ({ DeftSubagentRows: () => null }));
vi.mock('../deft/DeftGatesPanel', () => ({ DeftGatesPanel: () => null }));
vi.mock('../deft/DeftReviewCyclePanel', () => ({ DeftReviewCyclePanel: () => null }));
vi.mock('../deft/DeftBadges', () => ({ DeftDeliveryChip: () => <i>Deft chip</i>, DeftDriftBadges: () => <i data-testid="mock-drift" /> }));
vi.mock('../Stage/cockpit/LinkedConversations', () => ({
  LinkedConversations: ({ prUrl }: { prUrl: string }) => <div data-testid="mock-linked-conversations">{prUrl}</div>,
}));
// PAN-6515: the acceptance panel decides on its own whether to render; here only its mount and wiring matter.
const acceptanceEnabled = vi.hoisted(() => ({ value: false }));
vi.mock('../factory-results', () => ({
  AcceptancePanel: ({ variant, onOpenAcceptance }: { variant: string; onOpenAcceptance?: () => void }) =>
    acceptanceEnabled.value && variant === 'details' ? (
      <section data-testid="drawer-details-acceptance">
        <button type="button" onClick={onOpenAcceptance}>Open acceptance</button>
      </section>
    ) : null,
}));
vi.mock('../issue-view/StackDrawer', () => ({
  StackDrawer: ({ branch }: { branch: string }) => <div data-testid="mock-stack-drawer">{branch}</div>,
}));

import type { Agent } from '../../types';
import { useDashboardStore } from '../../lib/store';
import { summary } from '../epics/__tests__/epicFixtures';
import { resetDrawerIssueSubscriptionForTest } from '../drawer/useDrawerData';
import { shownSession } from '../issue-view/shownSession';
import { IssueDrawerDetails, type IssueDrawerDetailsProps } from './IssueDrawerDetails';

function agent(overrides: Partial<Agent> & { id: string }): Agent {
  return {
    issueId: 'PAN-1',
    runtime: 'claude-code',
    model: 'claude-sonnet-4-6',
    status: 'running',
    startedAt: '2026-05-22T00:00:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  };
}

function stubWorkspace(body: unknown, ok = true) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok, json: async () => body }) as Response));
}

function renderDetails(props: Partial<IssueDrawerDetailsProps> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenAgentConversation = vi.fn();
  const onOpenTab = vi.fn();
  const { unmount } = render(
    <QueryClientProvider client={queryClient}>
      <IssueDrawerDetails
        issueId="PAN-1"
        agents={[]}
        onOpenAgentConversation={onOpenAgentConversation}
        onOpenTab={onOpenTab}
        session={null}
        listsLoaded
        skillsAvailable
        skillsCount={null}
        {...props}
      />
    </QueryClientProvider>,
  );
  return { onOpenAgentConversation, onOpenTab, unmount };
}

beforeEach(() => {
  stubWorkspace({ exists: true, path: '/tmp/pan-1', containers: {} });
  useSharedTickMock.mockReturnValue(new Date('2026-05-22T00:00:00.000Z'));
  useIssueCostsQueryMock.mockReturnValue({ data: undefined });
  usePrQueryMock.mockReturnValue({ data: undefined });
  useReviewSessionsMock.mockReturnValue([]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetDrawerIssueSubscriptionForTest();
  useDashboardStore.setState({
    recentActivity: [],
    detailedActivity: [],
    agentsById: {},
    derivedIssueStateByIssueId: {},
    backendPanesById: {},
    issuesRaw: [],
  } as Parameters<typeof useDashboardStore.setState>[0]);
});

describe('IssueDrawerDetails', () => {
  it('PAN-6515: an enabled project shows Acceptance after Verification and opens the acceptance tab', () => {
    acceptanceEnabled.value = true;
    try {
      const { onOpenTab } = renderDetails();
      const verification = screen.getByTestId('drawer-details-verification');
      const acceptance = screen.getByTestId('drawer-details-acceptance');
      expect(verification.compareDocumentPosition(acceptance) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fireEvent.click(within(acceptance).getByRole('button', { name: 'Open acceptance' }));
      expect(onOpenTab).toHaveBeenCalledWith('acceptance');
    } finally {
      acceptanceEnabled.value = false;
    }
  });

  it('PAN-6515: a disabled project renders no Acceptance section', () => {
    renderDetails();
    expect(screen.getByTestId('drawer-details-verification')).toBeTruthy();
    expect(screen.queryByTestId('drawer-details-acceptance')).toBeNull();
  });

  it('has a Time section with the bar and the table under Status (PAN-7616)', () => {
    const now = Date.parse('2026-05-22T00:00:00.000Z'); // The mocked clock.
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'in-review', times: { spans: [{ step: 'build', from: now - 3_600_000, to: now - 600_000 }, { step: 'review', from: now - 600_000 }] } } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderDetails();
    const time = screen.getByTestId('drawer-details-time');
    expect(within(time).getByRole('heading', { name: 'Time' })).toBeInTheDocument();
    expect(within(time).getByTestId('issue-times-summary')).toHaveTextContent('Worked on for 1h 0m, 0% of it waiting. Longest: built, 50m.');
    expect(within(time).getByRole('img')).toBeInTheDocument();
    expect(within(time).getByRole('row', { name: /^Reviewed \(now\) 10m/ })).toBeInTheDocument();
  });

  it.each([
    ['planned', { plan: 'written' }, ['The issue', 'Why it waits', 'Latest']],
    ['closed', {}, ['The issue', 'Latest', 'Time']],
  ])('starts with the text of the issue, also when it is %s (PAN-8026)', async (state, derived, headings) => {
    useDashboardStore.setState({
      issuesRaw: [{ id: 'PAN-1', identifier: 'PAN-1', title: 'One', description: 'The login page forgets the user.', status: 'Todo', labels: [] }],
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state, ...derived } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderDetails();
    const text = screen.getByTestId('drawer-details-issue-text');
    expect(within(text).getByRole('heading', { name: 'The issue' })).toBeInTheDocument();
    expect(await within(text).findByText('The login page forgets the user.')).toBeInTheDocument();
    expect(screen.getAllByRole('heading').map((heading) => heading.textContent).slice(0, 3)).toEqual(headings);
  });

  describe('Latest (PAN-8026)', () => {
    const say = (n: number) => ({ id: `a${n}`, role: 'assistant', text: `Step ${n} is done.`, createdAt: `2026-05-21T23:0${n}:00.000Z` });
    const session = shownSession([agent({ id: 'agent-pan-1', role: 'work' })], [], 'agent-pan-1');
    const latest = () => within(screen.getByTestId('drawer-details-latest'));

    it('shows the five newest entries of the shown session, newest first, and opens the whole story', async () => {
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
        String(input).startsWith('/api/agents/agent-pan-1/conversation')
          ? Response.json({ messages: [1, 2, 3, 4, 5, 6, 7].map(say), workLog: [], streaming: false })
          : Response.json({}))));
      useDashboardStore.setState({ agentsById: { 'agent-pan-1': agent({ id: 'agent-pan-1', role: 'work', startedAt: '2026-05-21T23:00:00.000Z' }) } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
      const { onOpenTab } = renderDetails({ session });
      await latest().findByText('Step 7 is done.');
      expect(latest().getAllByText(/^Step/).map((row) => row.textContent)).toEqual([7, 6, 5, 4, 3].map((n) => `Step ${n} is done.`));
      expect(latest().getByText(/^started .* ago$/)).toBeInTheDocument();
      fireEvent.click(latest().getByRole('button', { name: 'The whole story' }));
      expect(onOpenTab).toHaveBeenCalledWith('short');
    });

    it('says so when nothing has happened, and only once the sessions are known', () => {
      const { unmount } = renderDetails();
      expect(latest().getByText('Nothing has happened yet. What the agents do shows up here.')).toBeInTheDocument();
      expect(latest().queryByRole('button', { name: 'The whole story' })).not.toBeInTheDocument();
      unmount();
      renderDetails({ listsLoaded: false });
      expect(latest().queryByText(/Nothing has happened/)).not.toBeInTheDocument();
    });
  });

  it('renders the six pipeline rows in order', () => {
    renderDetails();
    const rows = screen.getByTestId('drawer-details-pipeline').querySelectorAll('tr[data-phase]');
    expect(Array.from(rows).map((row) => row.getAttribute('data-phase'))).toEqual(['plan', 'work', 'review', 'test', 'ship', 'done']);
  });

  it('a phase with an agent shows its id and opens its conversation', () => {
    const { onOpenAgentConversation } = renderDetails({ agents: [agent({ id: 'agent-pan-1', role: 'work' })] });
    const row = screen.getByTestId('drawer-details-pipeline').querySelector('tr[data-phase="work"]') as HTMLElement;
    expect(row).toHaveTextContent('agent-pan-1');
    expect(row).toHaveTextContent('Running now');
    fireEvent.click(screen.getByTestId('drawer-details-open-work'));
    expect(onOpenAgentConversation).toHaveBeenCalledWith('agent-pan-1');
  });

  it("a phase row shows the agent's model and harness", () => {
    renderDetails({ agents: [agent({ id: 'agent-pan-1', role: 'work', model: 'claude-opus-5', harness: 'claude-code' })] });
    const row = screen.getByTestId('drawer-details-pipeline').querySelector('tr[data-phase="work"]') as HTMLElement;
    expect(row).toHaveTextContent('opus-5 · claude-code');
  });

  it("a phase with a live pane and no agent shows the pane's model and Running now, and no pane id", () => {
    useDashboardStore.setState({
      backendPanesById: {
        'pane-review-1': { id: 'pane-review-1', issue: 'PAN-1', role: 'review', model: 'claude-opus-5', harness: 'claude-code', state: 'working' },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderDetails();
    const row = screen.getByTestId('drawer-details-pipeline').querySelector('tr[data-phase="review"]') as HTMLElement;
    expect(row).toHaveTextContent('opus-5');
    expect(row).toHaveTextContent('Running now');
    expect(document.body).not.toHaveTextContent('pane-review-1');
    expect(screen.queryByTestId('drawer-details-open-review')).toBeNull();
  });

  it('a stopped agent does not hide a different, currently working pane for the same phase', () => {
    useDashboardStore.setState({
      backendPanesById: {
        'pane-work-2': { id: 'pane-work-2', issue: 'PAN-1', role: 'work', model: 'claude-opus-5', harness: 'claude-code', state: 'working' },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderDetails({ agents: [agent({ id: 'agent-pan-1-work-1', role: 'work', status: 'stopped' })] });
    const row = screen.getByTestId('drawer-details-pipeline').querySelector('tr[data-phase="work"]') as HTMLElement;
    expect(row).toHaveTextContent('Running now');
    expect(row).not.toHaveTextContent('started');
  });

  it('an exited pane adds no row content', () => {
    useDashboardStore.setState({
      backendPanesById: {
        'pane-review-1': { id: 'pane-review-1', issue: 'PAN-1', role: 'review', model: 'claude-opus-5', harness: 'claude-code', state: 'exited' },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderDetails();
    const row = screen.getByTestId('drawer-details-pipeline').querySelector('tr[data-phase="review"]') as HTMLElement;
    expect(row).toHaveTextContent('none');
    expect(row).toHaveTextContent('Not started');
  });

  it('a live agent row shows its running duration', () => {
    useSharedTickMock.mockReturnValue(new Date('2026-05-22T00:02:05.000Z'));
    renderDetails({ agents: [agent({ id: 'agent-pan-1', role: 'work', startedAt: '2026-05-22T00:00:00.000Z' })] });
    const row = screen.getByTestId('drawer-details-pipeline').querySelector('tr[data-phase="work"]') as HTMLElement;
    expect(row).toHaveTextContent('Running now · 2m');
  });

  it("the cost column sums an agent's cost rows and shows the issue total", () => {
    useIssueCostsQueryMock.mockReturnValue({
      data: {
        issueId: 'PAN-1',
        totalCost: 1.5,
        resolvedTotalCost: 2,
        totalTokens: 0,
        sessions: [
          { sessionId: '0f4c1a52-1d7e-4a52-9a1c-6f2b7d9e0a11', agentId: 'agent-pan-1', cost: 1, tokenCount: 400 },
          { sessionId: '7b9d2c30-5e6f-4b0a-8c3d-2a1f9e8d7c22', agentId: 'agent-pan-1', cost: 0.5, tokenCount: 200 },
          { sessionId: 'c3a1e8f4-9b2d-4e7a-a5c6-1d8f3b4a6e33', agentId: 'agent-pan-1-review-security', cost: 0.5, tokenCount: 100 },
        ],
      },
    });
    renderDetails({ agents: [agent({ id: 'agent-pan-1', role: 'work' })] });

    expect(screen.getByTestId('drawer-details-cost-work')).toHaveTextContent('$1.50');
    expect(screen.getByTestId('drawer-details-cost-total')).toHaveTextContent('$2.00');
  });

  it('shows no total row when the resolved total is zero', () => {
    useIssueCostsQueryMock.mockReturnValue({
      data: { issueId: 'PAN-1', totalCost: 0, resolvedTotalCost: 0, totalTokens: 0, sessions: [] },
    });
    renderDetails();
    expect(screen.queryByTestId('drawer-details-cost-total')).toBeNull();
  });

  it('the cost breakdown disclosure mounts CostsTab only while open', () => {
    renderDetails();
    expect(screen.queryByTestId('mock-costs-tab')).not.toBeInTheDocument();

    const toggle = screen.getByTestId('drawer-details-costs-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('drawer-details-costs')).toBeInTheDocument();
    expect(screen.getByTestId('mock-costs-tab')).toBeInTheDocument();
  });

  it('the Ship section renders the merge gate for a ready issue', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'ready' } },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderDetails();
    const ship = screen.getByTestId('drawer-details-ship');
    expect(ship.querySelector('[data-section="ship-progress-full"] [data-ship-status="ready"]')).toBeInTheDocument();
  });

  it('the Ship section shows the diff size and the merge commit', () => {
    usePrQueryMock.mockReturnValue({
      data: { issueId: 'PAN-1', pr: { additions: 12, deletions: 3, changedFiles: 1, mergeCommit: { oid: 'abc1234' } } },
    });
    renderDetails();
    expect(screen.getByTestId('drawer-details-diff')).toHaveTextContent('+12 −3 · 1 file · merged as abc1234');
  });

  it('the Ship section offers Create PR when there is no pull request', () => {
    renderDetails();
    const link = within(screen.getByTestId('drawer-details-ship')).getByTestId('drawer-details-create-pr');
    expect(link).toHaveAttribute('href', 'https://github.com/eltmon/overdeck/compare/main...feature%2Fpan-1?expand=1');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('the Ship section shows no Create PR link for an issue that stays on this computer (PAN-8021)', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working', staysLocal: true } },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderDetails();
    expect(screen.getByTestId('drawer-details-ship')).toBeInTheDocument();
    expect(screen.queryByTestId('drawer-details-create-pr')).toBeNull();
  });

  it('the Ship section shows no Create PR link once a pull request exists', () => {
    usePrQueryMock.mockReturnValue({
      data: { issueId: 'PAN-1', pr: { additions: 1, deletions: 0, changedFiles: 1 } },
    });
    renderDetails();
    expect(screen.getByTestId('drawer-details-diff')).toBeInTheDocument();
    expect(screen.queryByTestId('drawer-details-create-pr')).toBeNull();
  });

  // PAN-5310: a closed issue has nothing left to open a PR for or to
  // release — Create PR and the pickup controls both disappear.
  it('hides Create PR and why it waits for a tracker-done, derived-closed issue (ac1, ac2)', () => {
    useDashboardStore.setState({
      issuesRaw: [{
        id: 'issue-1', identifier: 'PAN-1', title: 'x', status: 'Done', state: 'done',
        priority: 0, labels: [], url: '', createdAt: '', updatedAt: '',
      }],
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'closed' } },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    const { unmount } = renderDetails();
    expect(screen.queryByTestId('drawer-details-create-pr')).toBeNull();
    expect(screen.queryByTestId('why-it-waits')).toBeNull();
    for (const label of ['Plan and start…', 'Start work', 'Release', 'Create PR']) {
      expect(screen.queryByText(label)).toBeNull();
    }
    // Unmount before the shared afterEach clears `issuesRaw`: otherwise a
    // still-mounted tree re-renders on that reset, flips its issue-record
    // query back to enabled, and fires a real fetch into the next test's
    // guarded-fetch assertion.
    unmount();
  });

  it('renders no linked conversations without a pull request', () => {
    renderDetails();
    expect(screen.queryByTestId('drawer-details-linked')).not.toBeInTheDocument();
  });

  it('renders linked conversations with the pull request url', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': { issueId: 'PAN-1', state: 'in-review', pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'review-requested', checks: 'green', mergeable: true } },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderDetails();
    expect(screen.getByTestId('drawer-details-linked')).toHaveTextContent('https://example.test/pr/1');
  });

  it('the stack disclosure sits in the workspace section, receiving the derived branch name', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', branch: { name: 'feature/pan-1' } } },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderDetails();
    const workspaceSection = document.querySelector('[data-section="DrawerWorkspaceSection"]') as HTMLElement;
    expect(within(workspaceSection).getByTestId('mock-stack-drawer')).toHaveTextContent('feature/pan-1');
  });

  it("falls back to the issue's own branch name when there is no derived branch", () => {
    renderDetails({ issueId: 'PAN-7' });
    expect(screen.getByTestId('mock-stack-drawer')).toHaveTextContent('feature/pan-7');
  });

  it('a phase without an agent shows no Open conversation button', () => {
    renderDetails({ agents: [agent({ id: 'agent-pan-1', role: 'work' })] });
    const row = screen.getByTestId('drawer-details-pipeline').querySelector('tr[data-phase="test"]') as HTMLElement;
    expect(row).toHaveTextContent('none');
    expect(screen.queryByTestId('drawer-details-open-test')).toBeNull();
    expect(screen.queryByTestId('drawer-details-open-done')).toBeNull();
  });

  it('says review has not started while no reviewer exists', () => {
    renderDetails();
    expect(screen.getByTestId('drawer-details-review')).toHaveTextContent('Review has not started.');
  });

  it('a quick-mode review lists its one reviewer, not four queued convoy lanes', () => {
    const { onOpenAgentConversation } = renderDetails({
      agents: [agent({ id: 'agent-pan-1-review', role: 'review', status: 'running' })],
    });
    const review = screen.getByTestId('drawer-details-review');
    const rows = review.querySelectorAll('[data-reviewer]');
    expect(Array.from(rows).map((row) => row.getAttribute('data-reviewer'))).toEqual(['review']);
    expect(review).not.toHaveTextContent('Review has not started.');
    expect(review).not.toHaveTextContent('starts when the convoy slot frees');
    fireEvent.click(within(review).getByTestId('drawer-details-open-reviewer-review'));
    expect(onOpenAgentConversation).toHaveBeenCalledWith('agent-pan-1-review');
  });

  it("with no reviewer agent left, shows the PR's own review verdict", () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': { issueId: 'PAN-1', state: 'ready', pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true } },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderDetails();
    const review = screen.getByTestId('drawer-details-review');
    expect(review).toHaveTextContent('Review approved.');
    expect(review).not.toHaveTextContent('Review has not started.');
    expect(review.querySelectorAll('[data-reviewer]')).toHaveLength(0);
  });

  it('a reviewer agent left over from an earlier convoy run is not listed as a convoy', () => {
    // The server reports only the review agent for the current (quick) run.
    useReviewSessionsMock.mockReturnValue([reviewSession('review')]);
    renderDetails({
      agents: [
        agent({ id: 'agent-pan-1-review', role: 'review', status: 'running' }),
        agent({ id: 'agent-pan-1-review-security', role: 'review', status: 'stopped' }),
      ],
    });
    const review = screen.getByTestId('drawer-details-review');
    const rows = review.querySelectorAll('[data-reviewer]');
    expect(Array.from(rows).map((row) => row.getAttribute('data-reviewer'))).toEqual(['review']);
    expect(review).not.toHaveTextContent('starts when the convoy slot frees');
  });

  it('lists the four reviewers once review has started', () => {
    useReviewSessionsMock.mockReturnValue([reviewSession('review'), reviewSession('reviewer', 'security')]);
    const { onOpenAgentConversation } = renderDetails({
      agents: [agent({ id: 'agent-pan-1-review-security', role: 'review', status: 'running' })],
    });
    const review = screen.getByTestId('drawer-details-review');
    const rows = review.querySelectorAll('[data-reviewer]');
    expect(Array.from(rows).map((row) => row.getAttribute('data-reviewer'))).toEqual(['security', 'correctness', 'performance', 'requirements']);
    expect(review).not.toHaveTextContent('Review has not started.');
    fireEvent.click(within(review).getByTestId('drawer-details-open-reviewer-security'));
    expect(onOpenAgentConversation).toHaveBeenCalledWith('agent-pan-1-review-security');
  });

  it('renders live activity with a link to the Activity tab', async () => {
    stubWorkspace({
      exists: true, path: '/tmp/pan-1', containers: {},
      issueId: 'PAN-1', title: null, trail: [],
      items: [{ id: 'a1', at: '2026-05-18T00:05:00.000Z', kind: 'stage', stage: 'working', text: 'Work started', details: null, level: 'info', source: null, link: null }],
    });
    const { onOpenTab } = renderDetails();
    await waitFor(() => expect(screen.getByTestId('drawer-details-activity')).toHaveTextContent('Work started'));
    fireEvent.click(screen.getByTestId('drawer-details-all-activity'));
    expect(onOpenTab).toHaveBeenCalledWith('activity');
  });

  it('renders the Skills link with the cached count, and hides it when skills are unavailable', () => {
    const { onOpenTab } = renderDetails({ skillsCount: 2 });
    const link = screen.getByTestId('drawer-details-skills-link');
    expect(link).toHaveTextContent('Skills: 2 changed for this issue');
    fireEvent.click(link);
    expect(onOpenTab).toHaveBeenCalledWith('skills');
  });

  it('hides the Skills link when skills are unavailable', () => {
    renderDetails({ skillsAvailable: false });
    expect(screen.queryByTestId('drawer-details-skills-link')).toBeNull();
  });

  it('renders no tasks panel and no skills disclosure', () => {
    renderDetails();
    expect(screen.queryByRole('button', { name: 'Skills for this issue', expanded: false })).toBeNull();
    expect(document.querySelector('[data-section="DrawerTasksList"]')).toBeNull();
  });

  it('renders the footer slot across both columns, and nothing without it', () => {
    renderDetails({ footer: <span data-testid="x-footer" /> });
    const footer = screen.getByTestId('drawer-details-footer');
    expect(footer).toHaveClass('col-span-full');
    expect(screen.getByTestId('drawer-details-grid')).toContainElement(footer);
    expect(footer).toContainElement(screen.getByTestId('x-footer'));
    cleanup();

    renderDetails();
    expect(screen.queryByTestId('drawer-details-footer')).toBeNull();
  });

  it('carries the cockpit markers', () => {
    renderDetails();
    for (const name of ['CrewStage', 'Cost / Artifacts / Ship homes', 'Awareness rail', 'UatEnvironmentPanel']) {
      const el = document.querySelector(`[data-section="${name}"]`);
      expect(el, name).toBeInTheDocument();
      expect(el?.closest('[hidden]'), `${name} is hidden`).toBeNull();
      expect(el?.attributes[0]?.name, `${name}: data-section is the first attribute`).toBe('data-section');
      expect(el?.className ?? '', `${name}: no hidden token`).not.toMatch(/(^|\s)hidden(\s|$)/);
    }
  });

  it('renders Verification and Workspace as the right-column sections, in that order', () => {
    renderDetails();
    const rail = document.querySelector('[data-section="Awareness rail"]') as HTMLElement;
    expect([...rail.querySelectorAll('h3')].map((heading) => heading.textContent)).toEqual(['Verification', 'Workspace']);
    const workspace = screen.getByTestId('drawer-details-workspace');
    const skills = screen.getByTestId('drawer-details-skills-link');
    expect(workspace.compareDocumentPosition(skills) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says why it waits after the issue and before the latest, with the stage of the issue (PAN-8032)', () => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'in-review' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderDetails();
    expect(screen.getAllByRole('heading', { level: 3 }).slice(0, 3).map((heading) => heading.textContent)).toEqual(['The issue', 'Why it waits', 'Latest']);
    expect(screen.getByTestId('why-it-waits')).toHaveTextContent('PAN-1 picked-up');
  });

  it('does not render the Active agent card', () => {
    renderDetails({ agents: [agent({ id: 'agent-pan-1', role: 'work', status: 'running' })] });
    expect(screen.queryByTestId('mock-active-agent')).toBeNull();
    expect(screen.queryByTestId('active-agent-panel')).toBeNull();
    expect(document.querySelector('[data-section="DrawerActiveAgent"]')).toBeNull();
  });

  it('opens the Checks view from the Verification section', () => {
    const { onOpenTab } = renderDetails();
    const verification = screen.getByTestId('drawer-details-verification');
    expect(within(verification).getByTestId('mock-gates')).toBeInTheDocument();
    fireEvent.click(within(verification).getByTestId('drawer-details-open-checks'));
    expect(onOpenTab).toHaveBeenCalledWith('checks');
  });

  it('renders the workspace and its stack in one Workspace section, and the test stack as the part after it (PAN-8031)', async () => {
    renderDetails();
    const workspace = screen.getByTestId('drawer-details-workspace');
    expect(await within(workspace).findByTestId('drawer-workspace-section')).toBeInTheDocument();
    const testStack = document.querySelector('[data-section="UatEnvironmentPanel"]') as HTMLElement;
    expect(within(testStack).getByTestId('mock-uat')).toBeInTheDocument();
    expect(workspace.nextElementSibling).toBe(testStack);
    expect(within(screen.getByTestId('drawer-details-ship')).getByTestId('mock-drift')).toBeInTheDocument();
    expect(within(workspace).getByTestId('drawer-workspace-section')).not.toHaveClass('bg-card');
    expect(within(workspace).queryByText('Workspace', { selector: 'div' })).toBeNull();
    expect(workspace.querySelector('[data-section="DrawerResourcesFacet"]')).toBeNull();
    expect(screen.queryByText('Containers')).toBeNull();
  });

  it('shows the no-workspace line when the workspace does not exist', async () => {
    stubWorkspace(null, false);
    const { onOpenTab } = renderDetails();
    expect(await screen.findByTestId('drawer-details-no-workspace')).toHaveTextContent('No workspace yet.');
    // PAN-7144: gathering a ticket's PRs starts here, also before it has a workspace.
    fireEvent.click(screen.getByRole('button', { name: 'Gather PRs from other projects' }));
    expect(onOpenTab).toHaveBeenCalledExactlyOnceWith('gather');
  });

  it.each([
    [true, 'Overdeck removed the work folder on Dec 26, 2026. The branch feature/pan-1 is kept. A new folder is made from it when work starts again.'],
    [false, 'Overdeck removed the work folder on Dec 26, 2026.'],
  ])('says that the folder was removed, and names the branch only when it is there: %s (PAN-7991)', async (branchKept, text) => {
    stubWorkspace({ exists: false, issueId: 'PAN-1', removed: { at: '2026-12-26T12:00:00Z', branch: 'feature/pan-1', branchKept } });
    renderDetails();
    await waitFor(() => expect(screen.getByTestId('drawer-details-no-workspace').textContent).toBe(text));
  });

  it('hides the no-workspace line when the workspace exists', async () => {
    renderDetails();
    await waitFor(() => expect(screen.queryByTestId('drawer-details-no-workspace')).toBeNull());
  });
});

describe('what every issue needs (PAN-8029)', () => {
  const API = { key: 'api', isHome: true, branch: 'fix-tax', defaultBranch: 'main', targetBranch: 'main', state: 'ready' };
  const row = (over: Record<string, unknown>) => ({ id: 'ws-1', projectId: 'api', kind: 'issue', issueId: 'pan-1', title: null, isArchived: false, ...over });
  let answers: Record<string, unknown>;

  beforeEach(() => {
    answers = { '/api/issues/PAN-1/members': { issueId: 'PAN-1', home: 'api', members: [] } };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const answer = answers[String(input)];
      return answer ? Response.json(answer) : Response.json({}, { status: 404 });
    }));
  });
  afterEach(() => {
    useDashboardStore.setState({ issuesRaw: [] });
    window.history.replaceState(null, '', '/');
  });
  const setIssue = (over: Record<string, unknown>) => useDashboardStore.setState({
    issuesRaw: [{ id: 'PAN-1', identifier: 'PAN-1', title: 'Fix tax', status: 'In Progress', priority: 2, labels: [], url: '', createdAt: '', updatedAt: '', ...over }],
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);

  it('names the assignee, or says that there is none', () => {
    const { unmount } = renderDetails();
    expect(screen.getByTestId('drawer-details-belongs')).toHaveTextContent(/^Assignee: Unassigned$/);
    unmount();
    setIssue({ assignee: { name: 'Ada Lovelace', email: 'ada@example.com' } });
    renderDetails();
    expect(screen.getByTestId('drawer-details-belongs')).toHaveTextContent(/^Assignee: Ada Lovelace$/);
  });

  it('has a button for each epic that lists the issue', async () => {
    answers['/api/epics'] = { epics: [summary('PAN-900', { ticketKeys: ['pan-1'] }), summary('PAN-901', { ticketKeys: ['PAN-2'] })] };
    renderDetails();
    fireEvent.click(await screen.findByRole('button', { name: 'Part of PAN-900' }));
    expect(screen.queryByRole('button', { name: 'Part of PAN-901' })).toBeNull();
    expect(window.location.pathname).toBe('/epics/PAN-900');
  });

  it('offers "Add repository" without a workspace', async () => {
    renderDetails();
    const section = screen.getByTestId('drawer-details-workspace');
    expect(await within(section).findByRole('button', { name: 'Add repository' })).toBeInTheDocument();
    expect(within(section).getByTestId('drawer-details-no-workspace')).toBeInTheDocument();
  });

  it('says that an issue with one repository was gathered, and what happens when it merges', async () => {
    setIssue({ source: 'github' });
    answers['/api/issues/PAN-1/members'] = { issueId: 'PAN-1', home: 'api', members: [{ ...API, adopted: true }] };
    renderDetails();
    const note = await screen.findByTestId('issue-gathered-note');
    expect(note).toHaveTextContent('Gathered from an existing PR · branch fix-tax');
    expect(note).toHaveTextContent('When the last one merges, PAN-1 moves to merged, verifying on main, and Overdeck closes it after its close-out checks.');
  });

  it.each([
    ['was not gathered', [API]],
    ['has several repositories', [{ ...API, adopted: true }, { ...API, key: 'web', isHome: false, adopted: true }]],
  ])('has no such note when the issue %s', async (_name, members) => {
    answers['/api/issues/PAN-1/members'] = { issueId: 'PAN-1', home: 'api', members };
    renderDetails();
    await screen.findByTestId('issue-member-api');
    expect(screen.queryByTestId('issue-gathered-note')).toBeNull();
  });

  it('"Folder" opens the tab Folder of the issue (PAN-8030)', async () => {
    answers['/api/workspace-registry'] = { workspaces: [row({ id: 'ws-main', kind: 'main', issueId: null }), row({ id: 'ws-2', issueId: 'PAN-2' }), row({})] };
    renderDetails();
    const button = await screen.findByTestId('issue-open-folder');
    expect(button).toHaveTextContent('Folder');
    fireEvent.click(button);
    // Without the drawer and without a deck in this window, the door goes to the address of the issue.
    expect(window.location.pathname + window.location.search).toBe('/issues/PAN-1?tab=folder');
    window.history.replaceState(null, '', '/');
  });

  it('has no "Folder" without a workspace of the issue', async () => {
    answers['/api/workspace-registry'] = { workspaces: [row({ id: 'ws-2', issueId: 'PAN-2' })] };
    renderDetails();
    await screen.findByRole('button', { name: 'Add repository' });
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => url === '/api/workspace-registry')).toBe(true));
    expect(screen.queryByTestId('issue-open-folder')).toBeNull();
    expect(screen.getByTestId('issue-gather-prs')).toBeInTheDocument();
  });
});
