/**
 * FR-7: Conversation-only pending input surfaces.
 * Tests that NeedsYouStrip and ConversationDock (the work dock's Live tab panel
 * list since PAN-5289; it ignores `expanded`):
 * 1. Materialize conversation-only entries with empty agent store (AC-1)
 * 2. Preserve agent-backed pending input entries (AC-3)
 * 3. Handle multiple conversations per docked issue (regression from cycle 13)
 *
 * AC-1 tests verify conversation-only rendering when no agents exist.
 * AC-3 test verifies agent-backed entries are preserved and routed with isConversation: false.
 *
 * PAN-5413: NeedsYouStrip now reads the shared Needs-you list
 * (useNeedsYouItems) instead of building its own; its cases drive
 * needsYou.useNeedsYouItems directly with items whose `subject` carries
 * `source`.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Set up all mocks BEFORE any imports to ensure hoisted vi.mock works
vi.mock('../lib/store', () => ({
  useDashboardStore: vi.fn(),
}));

vi.mock('../lib/useDecisions', () => ({
  usePendingInputSubjects: vi.fn(),
  usePendingAgentRequestDecisions: vi.fn(() => ({ decisions: [], isFetched: true })),
  // PAN-6511: NeedsYouStrip now calls useDecisions() for BoardDecision.
  useDecisions: vi.fn(() => []),
}));

// PAN-6511 (strip-work-filter): NeedsYouStrip's Ready-to-start/Having-trouble
// filter calls useProjectResolver, whose real implementation needs a
// QueryClientProvider these NeedsYouStrip renders don't wrap with.
vi.mock('../lib/selectors/projectOf', () => ({ useProjectResolver: () => ({ issue: () => undefined, conversation: () => undefined }) }));

vi.mock('../lib/simple/useStartIssue', () => ({ useStartIssue: () => ({ start: vi.fn(), pending: false, needsPlan: false, problem: null }) }));

vi.mock('../lib/simple/useSimpleActions', () => ({
  useSimpleActions: vi.fn(),
}));

// Mock convoDock with default empty dock; will be configured per test
vi.mock('../lib/convoDock', () => ({
  useConvoDock: vi.fn(() => ({
    items: [],
    expanded: true,
    remove: vi.fn(),
    setExpanded: vi.fn(),
  })),
}));

// PAN-8028: the words come from the project list and the conversations, whose reads are out of scope here.
vi.mock('../components/issue-times/useWordsOf', () => ({ useWordsOf: () => () => ({ text: 'Building', headline: 'An agent writes the code', sentence: 'Nothing needs you.' }) }));

vi.mock('../lib/simple/derive', () => ({
  bucketSimpleHome: vi.fn(),
  deriveSimpleIssue: vi.fn(),
}));

vi.mock('../lib/selectors/needsYou', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/selectors/needsYou')>()),
  useNeedsYouItems: vi.fn(() => []),
}));

// Mock DrawerAgentSession and related exports
vi.mock('../components/drawer/DrawerAgentSession', () => ({
  DrawerAgentSession: ({ agentId }: any) => (
    <div data-testid="drawer-agent-session">
      <div>{agentId}</div>
    </div>
  ),
  pickDefaultDrawerAgent: vi.fn((agents: any) => agents?.[0] ?? null),
  pickDefaultSessionId: vi.fn((agents: any) => agents?.[0]?.id ?? null),
}));

// Mock HomeComposer to avoid unrelated requests
vi.mock('../components/home/HomeComposer', () => ({
  HomeComposer: () => <div data-testid="home-composer" />,
}));

// Mock GetSetUpCard (PAN-4282): it fetches /api/prerequisites on mount, which
// this file's SimpleHomePage case does not stub — the fetch guard in
// test-setup.ts fails any unmocked request.
vi.mock('../components/home/GetSetUpCard', () => ({
  GetSetUpCard: () => null,
  // PAN-6033: Simple Home reads the report to place the card or the strip.
  useGetSetUpReport: () => ({ report: undefined, valid: false, requiredFailing: false, dockerMissing: false, recheck: async () => {}, isRefreshing: false }),
}));

// Now import after all mocks are in place
import { NeedsYouStrip } from '../components/KanbanBoard/NeedsYouStrip';
import { ConversationDock } from '../components/dock/ConversationDock';
import { SimpleHomePage } from '../components/simple/SimpleHomePage';
import * as store from '../lib/store';
import * as decisions from '../lib/useDecisions';
import * as simpleActions from '../lib/simple/useSimpleActions';
import * as convoDock from '../lib/convoDock';
import * as derive from '../lib/simple/derive';
import * as needsYou from '../lib/selectors/needsYou';

const mockIssue = {
  identifier: 'PAN-1',
  title: 'Test Issue',
  status: 'in-progress' as const,
  createdAt: new Date(Date.now() - 100000).toISOString(),
  updatedAt: new Date().toISOString(),
};

const mockAgent = {
  id: 'agent-test-1',
  issueId: 'PAN-1',
  status: 'running' as const,
  name: 'test-agent',
  pendingInputKinds: ['question'] as const,
} as any;

describe('FR-7: Conversation-only pending input surfaces', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(needsYou.useNeedsYouItems).mockReturnValue([]);
    vi.mocked(convoDock.useConvoDock).mockReturnValue({
      items: [],
      expanded: true,
      remove: vi.fn(),
      setExpanded: vi.fn(),
    });

    // Default: empty store, no pending subjects
    vi.mocked(store.useDashboardStore).mockImplementation((selector) => {
      const state = {
        issuesRaw: [mockIssue],
        agentsById: {},
        derivedIssueStateByIssueId: {},
        backendPanesById: {},
        // PAN-7685: Simple Home says whether a project's main is failing.
        ciByProjectKey: {},
        activityFeedByKey: {},
        // PAN-6511: NeedsYouStrip reads drawer.issueId for the board hold.
        drawer: { issueId: null, tab: 'overview' },
      };
      return selector(state as any);
    });

    vi.mocked(decisions.usePendingInputSubjects).mockReturnValue([]);
    vi.mocked(simpleActions.useSimpleActions).mockReturnValue({
      tell: { mutate: vi.fn(), isPending: false },
      recover: { mutate: vi.fn(), isPending: false },
      unstick: { mutate: vi.fn(), isPending: false },
      answer: { mutate: vi.fn(), isPending: false },
      unpause: { mutate: vi.fn(), isPending: false },
      allowOnce: { mutate: vi.fn(), isPending: false },
    } as any);

    // Default: no agent-backed needs-you items, just an empty derivation
    const emptyDerivation = {
      issue: mockIssue,
      primaryAgent: undefined,
      pendingInputAgent: undefined,
      display: { sentence: '' },
      agentStuck: false,
      reviewStuck: false,
    };
    vi.mocked(derive.bucketSimpleHome).mockReturnValue({
      needsYou: [],
    } as any);
    vi.mocked(derive.deriveSimpleIssue).mockReturnValue(emptyDerivation as any);
  });

  describe('NeedsYouStrip: AC-1', () => {
    it('AC-1: renders conversation-only question without agent in store', () => {
      const since = new Date().toISOString();
      vi.mocked(needsYou.useNeedsYouItems).mockReturnValue([
        {
          key: 'issue:PAN-1',
          kind: 'pending-input',
          title: 'PAN-1',
          ask: 'Ready to proceed?',
          open: vi.fn(),
          subject: {
            agentId: 'conv-001',
            source: 'conversation',
            issueId: 'PAN-1',
            kinds: ['askUserQuestion'],
            permissionRequestIds: [],
            since,
            // PAN-6511: a structured question (toolUseId + options) routes to
            // the shared answer form (BoardDecision) instead of free text.
            pendingAskUserQuestion: { toolUseId: 'tool-conv-001', askedAt: since, questions: [{ question: 'Ready to proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
          },
        } as any,
      ]);

      render(<NeedsYouStrip onOpenIssue={vi.fn()} />);

      expect(screen.getByText('Ready to proceed?')).toBeInTheDocument();
      expect(screen.getByText('PAN-1')).toBeInTheDocument();
    });

    it('AC-1: two conversations on one issue are one Needs-you row (K-D9)', () => {
      const since = new Date().toISOString();
      vi.mocked(needsYou.useNeedsYouItems).mockReturnValue([
        {
          key: 'issue:PAN-1',
          kind: 'pending-input',
          title: 'PAN-1',
          ask: 'First conversation',
          open: vi.fn(),
          subject: {
            agentId: 'conv-a',
            source: 'conversation',
            issueId: 'PAN-1',
            kinds: ['askUserQuestion'],
            permissionRequestIds: [],
            since,
            pendingAskUserQuestion: { toolUseId: 'tool-conv-a', askedAt: since, questions: [{ question: 'First conversation', options: [{ label: 'Yes' }, { label: 'No' }] }] },
          },
        } as any,
      ]);

      render(<NeedsYouStrip onOpenIssue={vi.fn()} />);

      expect(screen.getAllByTestId('needs-you-strip-row')).toHaveLength(1);
      expect(screen.getByText('First conversation')).toBeInTheDocument();
      expect(screen.queryByText('Second conversation')).not.toBeInTheDocument();
      expect(screen.getByTestId('needs-you-strip-count')).toHaveTextContent('1');
    });

    it('AC-1: routes a structured conversation question through the shared answer transport', async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);

      const since = new Date().toISOString();
      vi.mocked(needsYou.useNeedsYouItems).mockReturnValue([
        {
          key: 'issue:PAN-1',
          kind: 'pending-input',
          title: 'PAN-1',
          ask: 'Respond?',
          open: vi.fn(),
          issueId: 'PAN-1',
          subject: {
            agentId: 'conv-route-test',
            source: 'conversation',
            issueId: 'PAN-1',
            kinds: ['askUserQuestion'],
            permissionRequestIds: [],
            since,
            // PAN-6511: a structured question (toolUseId + options) routes to
            // the shared answer form, which answers a conversation via a
            // tool-use-tagged message, not the old free-text `answer` mutation.
            pendingAskUserQuestion: { toolUseId: 'tool-route-test', askedAt: since, questions: [{ question: 'Respond?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
          },
        } as any,
      ]);

      render(<NeedsYouStrip onOpenIssue={vi.fn()} />);

      fireEvent.click(screen.getByRole('button', { name: /Yes/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      const [url, init] = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];
      expect(url).toBe('/api/conversations/conv-route-test/message');
      expect(JSON.parse(String(init.body))).toEqual(expect.objectContaining({ answersToolUseId: 'tool-route-test' }));
      vi.unstubAllGlobals();
    });

    it('AC-3: preserves agent-backed pending input, routed through the agent answer-question endpoint', async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);

      // Mock bucketSimpleHome to return agent-backed needs-you item
      const mockAgentDerivation = {
        issue: mockIssue,
        primaryAgent: mockAgent,
        pendingInputAgent: mockAgent,
        display: { sentence: 'Agent question' },
        agentStuck: false,
        reviewStuck: false,
      };

      vi.mocked(derive.bucketSimpleHome).mockReturnValue({
        needsYou: [
          {
            source: 'agent' as const,
            derivation: mockAgentDerivation,
            kind: 'question' as const,
            subjectId: 'agent-test-1',
          },
        ],
      } as any);

      vi.mocked(derive.deriveSimpleIssue).mockReturnValue(mockAgentDerivation as any);

      const since = new Date().toISOString();
      vi.mocked(needsYou.useNeedsYouItems).mockReturnValue([
        {
          key: 'issue:PAN-1',
          kind: 'pending-input',
          title: 'PAN-1',
          ask: 'Agent needs input',
          open: vi.fn(),
          issueId: 'PAN-1',
          subject: {
            agentId: 'agent-test-1',
            source: 'agent',
            issueId: 'PAN-1',
            kinds: ['askUserQuestion'],
            permissionRequestIds: [],
            since,
            pendingAskUserQuestion: { toolUseId: 'tool-agent-test-1', askedAt: since, questions: [{ question: 'Agent needs input', options: [{ label: 'Yes' }, { label: 'No' }] }] },
          },
        } as any,
      ]);

      vi.mocked(store.useDashboardStore).mockImplementation((selector) => {
        const state = {
          issuesRaw: [mockIssue],
          agentsById: { 'agent-test-1': mockAgent },
          derivedIssueStateByIssueId: {},
        backendPanesById: {},
        drawer: { issueId: null, tab: 'overview' },
        };
        return selector(state as any);
      });

      render(<NeedsYouStrip onOpenIssue={vi.fn()} />);

      fireEvent.click(screen.getByRole('button', { name: /Yes/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      // Agent-backed entry routes through the agent answer-question endpoint
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
        '/api/agents/agent-test-1/answer-question',
        expect.objectContaining({ body: JSON.stringify({ answers: ['Yes'], toolUseId: 'tool-agent-test-1' }) }),
      ));
      vi.unstubAllGlobals();
    });

    it("AC-1: routes the answer to the subject's agent, not the derivation's pendingInputAgent, when two agents wait on one issue (review PAN-5413)", async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);

      // deriveSimpleIssue picked agent-work as pendingInputAgent, but the
      // selector's item is the question asked by a different agent on the
      // same issue, agent-worker.
      const otherAgent = {
        id: 'agent-work',
        issueId: 'PAN-1',
        status: 'running' as const,
        name: 'other-agent',
        pendingInputKinds: ['question'] as const,
      } as any;
      const mockAgentDerivation = {
        issue: mockIssue,
        primaryAgent: otherAgent,
        pendingInputAgent: otherAgent,
        display: { sentence: 'Agent question' },
        agentStuck: false,
        reviewStuck: false,
      };

      vi.mocked(derive.bucketSimpleHome).mockReturnValue({
        needsYou: [
          {
            source: 'agent' as const,
            derivation: mockAgentDerivation,
            kind: 'question' as const,
            subjectId: 'agent-work',
          },
        ],
      } as any);

      vi.mocked(derive.deriveSimpleIssue).mockReturnValue(mockAgentDerivation as any);

      const since = new Date().toISOString();
      vi.mocked(needsYou.useNeedsYouItems).mockReturnValue([
        {
          key: 'issue:PAN-1',
          kind: 'pending-input',
          title: 'PAN-1',
          ask: 'Which schema?',
          open: vi.fn(),
          issueId: 'PAN-1',
          subject: {
            agentId: 'agent-worker',
            source: 'agent',
            issueId: 'PAN-1',
            kinds: ['askUserQuestion'],
            permissionRequestIds: [],
            since,
            pendingAskUserQuestion: { toolUseId: 'tool-agent-worker', askedAt: since, questions: [{ question: 'Which schema?', options: [{ label: 'v1' }, { label: 'v2' }] }] },
          },
        } as any,
      ]);

      vi.mocked(store.useDashboardStore).mockImplementation((selector) => {
        const state = {
          issuesRaw: [mockIssue],
          agentsById: { 'agent-work': otherAgent, 'agent-worker': mockAgent },
          derivedIssueStateByIssueId: {},
          backendPanesById: {},
          drawer: { issueId: null, tab: 'overview' },
        };
        return selector(state as any);
      });

      render(<NeedsYouStrip onOpenIssue={vi.fn()} />);

      fireEvent.click(screen.getByRole('button', { name: /v2/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
        '/api/agents/agent-worker/answer-question',
        expect.objectContaining({ body: JSON.stringify({ answers: ['v2'], toolUseId: 'tool-agent-worker' }) }),
      ));
      vi.unstubAllGlobals();
    });

    it('AC-1: a conversation with no issue renders an Open row that calls item.open()', () => {
      const since = new Date().toISOString();
      const openSpy = vi.fn();
      vi.mocked(needsYou.useNeedsYouItems).mockReturnValue([
        {
          key: 'conversation:helper',
          kind: 'pending-input',
          title: 'Helper conversation',
          ask: 'Pick a port?',
          open: openSpy,
          subject: {
            agentId: 'helper',
            source: 'conversation',
            kinds: ['askUserQuestion'],
            permissionRequestIds: [],
            since,
          },
        } as any,
      ]);

      render(<NeedsYouStrip onOpenIssue={vi.fn()} />);

      expect(screen.getByText('Helper conversation')).toBeInTheDocument();
      expect(screen.getByText('Pick a port?')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByPlaceholderText('Type your answer…')).not.toBeInTheDocument();
    });
  });

  describe('ConversationDock: AC-1', () => {
    it('AC-1: materializes conversation-only entry without agent', () => {
      vi.mocked(decisions.usePendingInputSubjects).mockReturnValue([
        {
          agentId: 'conv-dock-001',
          issueId: 'PAN-1',
          since: new Date().toISOString(),
          pendingAskUserQuestion: {
            questions: [{ question: 'Dock conv' }],
          },
        } as any,
      ]);

      // The dock reads agents' questions from the query cache (PAN-7201).
      render(<QueryClientProvider client={new QueryClient()}><ConversationDock /></QueryClientProvider>);

      expect(screen.getByText('conv-dock-001')).toBeInTheDocument();
      expect(screen.getByText(/PAN-1.*Test Issue/)).toBeInTheDocument();
    });

    it('AC-1 + Regression: materializes multiple conversations for same docked issue', () => {
      // Set up docked issue PAN-1
      vi.mocked(convoDock.useConvoDock).mockReturnValue({
        items: [{ issueId: 'PAN-1', addedAt: Date.now() }],
        expanded: true,
        remove: vi.fn(),
        setExpanded: vi.fn(),
      });

      // Two conversations for the docked issue (no agents in store)
      vi.mocked(decisions.usePendingInputSubjects).mockReturnValue([
        {
          agentId: 'conv-docked-1',
          issueId: 'PAN-1',
          since: new Date().toISOString(),
          pendingAskUserQuestion: {
            questions: [{ question: 'First' }],
          },
        } as any,
        {
          agentId: 'conv-docked-2',
          issueId: 'PAN-1',
          since: new Date().toISOString(),
          pendingAskUserQuestion: {
            questions: [{ question: 'Second' }],
          },
        } as any,
      ]);

      vi.mocked(store.useDashboardStore).mockImplementation((selector) => {
        const state = {
          issuesRaw: [mockIssue],
          agentsById: {},
          derivedIssueStateByIssueId: {},
        backendPanesById: {},
        };
        return selector(state as any);
      });

      // The dock reads agents' questions from the query cache (PAN-7201).
      render(<QueryClientProvider client={new QueryClient()}><ConversationDock /></QueryClientProvider>);

      // Both conversations should appear, replacing the empty issue panel
      expect(screen.getByText('conv-docked-1')).toBeInTheDocument();
      expect(screen.getByText('conv-docked-2')).toBeInTheDocument();

      // Issue panel should not render twice (no empty issue entry)
      const issueTitles = screen.queryAllByText(/PAN-1.*Test Issue/);
      expect(issueTitles.length).toBe(2); // One per conversation panel
    });
  });

  describe('SimpleHomePage: AC-1', () => {
    it('AC-1: renders conversation-only pending subject via the shared Needs-you list in SimpleHomePage', () => {
      // Set up SimpleHomePage with a conversation-only pending subject via the shared Needs-you list
      const convSimpleDerivation = {
        issue: mockIssue,
        primaryAgent: undefined,
        pendingInputAgent: undefined,
        display: { sentence: '' },
        agentStuck: false,
        reviewStuck: false,
      };

      const subject = {
        agentId: 'conv-simple-001',
        issueId: 'PAN-1',
        permissionRequestIds: [],
        since: new Date().toISOString(),
        pendingAskUserQuestion: {
          toolUseId: 'tool-simple-1',
          askedAt: '2026-12-29T00:00:00.000Z',
          questions: [{ question: 'SimpleHomePage conversation question', options: [] }],
        },
      } as any;

      vi.mocked(decisions.usePendingInputSubjects).mockReturnValue([subject]);

      // Complete bucket structure with all required arrays
      // Conversation subjects route through the shared Needs-you list, not bucketSimpleHome.
      vi.mocked(derive.bucketSimpleHome).mockReturnValue({
        needsYou: [],
        working: [],
        ready: [],
        finished: [],
      } as any);

      vi.mocked(derive.deriveSimpleIssue).mockReturnValue(convSimpleDerivation as any);

      vi.mocked(needsYou.useNeedsYouItems).mockReturnValue([
        {
          key: 'issue:PAN-1',
          kind: 'pending-input',
          title: 'PAN-1',
          ask: 'SimpleHomePage conversation question',
          open: vi.fn(),
          subject,
        } as any,
      ]);

      // SimpleHomePage reads the project list (PAN-6033 fresh-install layout).
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/issues/resource-allocated?scan=1&kept=1' || url === '/api/registered-projects') return Response.json([]);
        return new Response('not found', { status: 404 });
      }));

      // Wrap with QueryClientProvider because SimpleHomePage calls useQuery
      const queryClient = new QueryClient();
      render(
        <QueryClientProvider client={queryClient}>
          <SimpleHomePage />
        </QueryClientProvider>
      );

      // Verify conversation question appears as actionable card in SimpleHomePage
      expect(screen.getByText('SimpleHomePage conversation question')).toBeInTheDocument();
      // Issue ID is part of a larger text node (e.g., "Question · PAN-1")
      expect(screen.getByText(/PAN-1/)).toBeInTheDocument();
    });
  });

  describe('ConversationDock: AC-3', () => {
    it('AC-3: preserves agent-backed dock panel when agent exists for docked issue', () => {
      // Set up docked issue with agent pending input
      vi.mocked(convoDock.useConvoDock).mockReturnValue({
        items: [{ issueId: 'PAN-1', addedAt: Date.now() }],
        expanded: true,
        remove: vi.fn(),
        setExpanded: vi.fn(),
      });

      // Agent snapshot for the docked issue — this is what AC-3 tests: agent preservation
      const mockAgentDerivation = {
        issue: mockIssue,
        primaryAgent: mockAgent,
        pendingInputAgent: mockAgent,
        display: { sentence: 'Agent waiting' },
        agentStuck: false,
        reviewStuck: false,
      };

      // Only agent-backed pending subject (no coexistence test)
      vi.mocked(decisions.usePendingInputSubjects).mockReturnValue([
        {
          agentId: 'agent-test-1',
          issueId: 'PAN-1',
          since: new Date().toISOString(),
          pendingAskUserQuestion: {
            questions: [{ question: 'Agent input needed' }],
          },
        } as any,
      ]);

      vi.mocked(store.useDashboardStore).mockImplementation((selector) => {
        const state = {
          issuesRaw: [mockIssue],
          agentsById: { 'agent-test-1': mockAgent },
          derivedIssueStateByIssueId: {},
        backendPanesById: {},
        drawer: { issueId: null, tab: 'overview' },
        };
        return selector(state as any);
      });

      vi.mocked(derive.deriveSimpleIssue).mockReturnValue(mockAgentDerivation as any);

      // Wrap with QueryClientProvider using ESM import to match DrawerAgentSession's React Query context
      const queryClient = new QueryClient();
      render(
        <QueryClientProvider client={queryClient}>
          <ConversationDock />
        </QueryClientProvider>
      );

      // Verify agent panel is rendered for the docked issue
      expect(screen.getByText(/PAN-1.*Test Issue/)).toBeInTheDocument();
      // DrawerAgentSession mock renders agent identity; scope query to avoid ambiguous match
      const drawerSession = screen.getByTestId('drawer-agent-session');
      expect(drawerSession).toBeInTheDocument();
      expect(within(drawerSession).getByText('agent-test-1')).toBeInTheDocument();
    });
  });
});
