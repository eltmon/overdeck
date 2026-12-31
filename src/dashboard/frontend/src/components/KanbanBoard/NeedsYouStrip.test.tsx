/**
 * PAN-4399 — the "Start work" Needs-you card names the reason a gave-up
 * post-planning auto-start never produced a work agent, instead of the
 * generic "Planned, not started" label a plan simply awaiting its first start gets.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../DialogProvider', () => ({
  useAlert: () => vi.fn(),
  useConfirm: () => vi.fn(async () => true),
}));

// PAN-6511: NeedsYouStrip now calls useDecisions() for BoardDecision; its
// real implementation polls many endpoints (fleet, disk alert, Anywhere
// status, …) that are out of scope for these cases.
vi.mock('../../lib/useDecisions', () => ({ useDecisions: () => [] }));

// PAN-6511 (strip-work-filter): the Ready-to-start/Having-trouble filter
// resolves a derivation's project via useProjectResolver, whose real
// implementation polls registered projects and conversations — out of scope
// for these cases, which only exercise the main items list filter.
vi.mock('../../lib/selectors/projectOf', () => ({ useProjectResolver: () => ({ issue: () => undefined, conversation: () => undefined }) }));

// PAN-8028: the words come from the project list and the conversations, whose reads are out of scope here.
vi.mock('../issue-times/useWordsOf', () => ({ useWordsOf: () => () => ({ text: 'Building', headline: 'An agent writes the code', sentence: 'Nothing needs you.' }) }));

const mockUseNeedsYouItems = vi.fn();
vi.mock('../../lib/selectors/needsYou', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/selectors/needsYou')>()),
  useNeedsYouItems: () => mockUseNeedsYouItems(),
}));

vi.mock('../../lib/simple/useSimpleActions', () => ({
  useSimpleActions: () => ({
    tell: { mutate: vi.fn(), isPending: false },
    recover: { mutate: vi.fn(), isPending: false },
    unstick: { mutate: vi.fn(), isPending: false },
  }),
}));

import { NeedsYouRow, NeedsYouStrip } from './NeedsYouStrip';
import { deriveSimpleIssue } from '../../lib/simple/derive';
import { issueStateWords } from '../../lib/issueStateWords';
import { registerDrawerHost } from '../../lib/openIssue';
import { seedDashboardStore } from '../../test-utils/renderCounter';
import { useDashboardStore } from '../../lib/store';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import type { DerivedIssueState, Issue } from '../../types';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useLoopPopupHold } from '../../lib/loop/loopPopupHold';
import { usePendingInputDialogs } from '../../App/hooks/usePendingInputDialogs';

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'PAN-4399',
    identifier: 'PAN-4399',
    title: 'Post-planning auto-spawn fails silently',
    status: 'In Progress',
    priority: 2,
    labels: [],
    url: '',
    state: 'in_progress',
    ...overrides,
  } as Issue;
}

const wordsFor = (derived: DerivedIssueState) => issueStateWords({ derived, issue: makeIssue(), standing: null, now: Date.now() });

function renderRow(derived: DerivedIssueState) {
  seedDashboardStore({ ...INITIAL_READ_MODEL_STATE, derivedIssueStateByIssueId: { [derived.issueId]: derived } } as Parameters<typeof seedDashboardStore>[0]);
  const item = deriveSimpleIssue(makeIssue(), wordsFor(derived), [], derived, []);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <NeedsYouRow item={item} kind="start-work" onOpen={() => {}} />
    </QueryClientProvider>,
  );
}

describe('NeedsYouRow — work-not-started (PAN-4399)', () => {
  it('says that the start failed, why, and offers to start again', () => {
    renderRow({
      issueId: 'PAN-4399',
      state: 'working',
      attention: 'work-not-started',
      workStart: { status: 'not-started', at: '2026-09-29T10:00:00.000Z', error: 'spawn guardrails still refused the work agent' },
    });

    expect(screen.getByText('The start failed')).toBeInTheDocument();
    expect(screen.getByText(/spawn guardrails still refused the work agent/)).toHaveAttribute('title', 'spawn guardrails still refused the work agent');
    expect(screen.getByRole('button', { name: 'Start again' })).toBeEnabled();
  });

  it('says the same about a start that the server recorded as failed (PAN-7978)', () => {
    renderRow({
      issueId: 'PAN-4399',
      state: 'planned',
      start: { phase: 'failed', step: 'work', at: '2026-12-29T10:00:00.000Z', reason: 'Overdeck restarted during the start.' },
    });

    expect(screen.getByText('The start failed')).toBeInTheDocument();
    expect(screen.getByText(/Overdeck restarted during the start\./)).toBeInTheDocument();
    expect(screen.queryByText('Planned, not started')).toBeNull();
  });

  it('PAN-8035: the title shows the hover card and opens the drawer', () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
    const { openIssue: ownOpenIssue } = useDashboardStore.getState();
    const openIssue = vi.fn();
    const stopHosting = registerDrawerHost();
    try {
      renderRow({ issueId: 'PAN-4399', state: 'planned' });
      useDashboardStore.setState({ issuesRaw: [makeIssue()], openIssue });
      const title = screen.getByRole('link', { name: 'Post-planning auto-spawn fails silently' });
      expect(title).toHaveClass('truncate', 'text-xs', 'font-medium');
      fireEvent.mouseEnter(title);
      act(() => { vi.advanceTimersByTime(400); });
      expect(document.querySelector('[data-component="issue-peek"]')).toHaveTextContent('Post-planning auto-spawn fails silently');
      fireEvent.click(title);
      expect(openIssue).toHaveBeenCalledWith('PAN-4399', undefined, undefined, undefined);
    } finally {
      stopHosting();
      useDashboardStore.setState({ openIssue: ownOpenIssue });
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('falls back to the ordinary "Planned, not started" label when there is no workStartError', () => {
    renderRow({ issueId: 'PAN-4399', state: 'planned' });

    expect(screen.getByText('Planned, not started')).toBeInTheDocument();
    // The number and the title are links (PAN-8072).
    expect(screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['PAN-4399', '/issues/PAN-4399'], ['Post-planning auto-spawn fails silently', '/issues/PAN-4399'],
    ]);
    expect(screen.queryByText('The start failed')).toBeNull();
  });
});

describe('NeedsYouStrip — Flywheel item opens through item.open() (PAN-5684)', () => {
  afterEach(() => {
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE });
    vi.clearAllMocks();
  });

  it("renders a Flywheel item with issueId as the generic item card, and Open calls the item's open mock", () => {
    const openMock = vi.fn();
    const flyItem: NeedsYouItem = {
      key: 'flywheel:decide-x',
      kind: 'flywheel',
      title: 'PAN-1',
      ask: 'decide X',
      open: openMock,
      issueId: 'PAN-1',
      target: 'https://example.com/x',
    };
    mockUseNeedsYouItems.mockReturnValue([flyItem]);
    seedDashboardStore({
      ...INITIAL_READ_MODEL_STATE,
      issuesRaw: [makeIssue({ identifier: 'PAN-1', id: 'PAN-1' })],
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working', attention: 'needs-you' } as DerivedIssueState },
    } as Parameters<typeof seedDashboardStore>[0]);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <NeedsYouStrip onOpenIssue={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(screen.getByText('decide X')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(openMock).toHaveBeenCalledTimes(1);
  });
});

/** PAN-6511 (WI-5, strip-routing). */
describe('NeedsYouStrip — board decisions and the board hold (PAN-6511)', () => {
  afterEach(() => {
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE });
    useLoopPopupHold.getState().setBoard(false);
    useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set(), resolvedPlanToolUseIds: new Set() });
    vi.clearAllMocks();
  });

  it('strip-routing.ac4: an open-kind item (no structured payload) renders Open, calls item.open() once, and sends no answer POST', () => {
    const openMock = vi.fn();
    const fetchMock = vi.fn(async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const plainItem: NeedsYouItem = {
        key: 'agent:agent-plain',
        kind: 'pending-input',
        title: 'Needs manual review',
        ask: 'Check the logs',
        open: openMock,
      };
      mockUseNeedsYouItems.mockReturnValue([plainItem]);

      const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <NeedsYouStrip onOpenIssue={vi.fn()} />
        </QueryClientProvider>,
      );

      expect(screen.getByText('Check the logs')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      expect(openMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('answer-question'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('strip-routing.ac5: holds the app-wide question modal while mounted with the drawer closed, keeps a typed draft as a second question arrives, and releases on drawer-open and on unmount', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
    qc.setQueryData(['conv-ask-user-question'], []);

    const questionFor = (agentId: string, issueId: string) => ({
      toolUseId: `tool-${agentId}`,
      askedAt: '2026-12-05T10:00:00.000Z',
      questions: [{ question: `Which way, ${issueId}?`, options: [{ label: 'Left' }, { label: 'Right' }] }],
    });
    const itemFor = (agentId: string, issueId: string): NeedsYouItem => ({
      key: `agent:${agentId}`,
      kind: 'pending-input',
      title: `${issueId} — Which way?`,
      ask: 'Which way?',
      issueId,
      open: vi.fn(),
      subject: {
        agentId,
        source: 'agent',
        issueId,
        kinds: ['askUserQuestion'],
        permissionRequestIds: [],
        since: '2026-12-05T10:00:00.000Z',
        pendingAskUserQuestion: questionFor(agentId, issueId),
      },
    });

    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      agentsById: { 'agent-a': { id: 'agent-a', issueId: 'PAN-1', status: 'running', pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: questionFor('agent-a', 'PAN-1') } },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    mockUseNeedsYouItems.mockReturnValue([itemFor('agent-a', 'PAN-1')]);

    const { unmount: unmountStrip } = render(
      <QueryClientProvider client={qc}>
        <NeedsYouStrip onOpenIssue={vi.fn()} />
      </QueryClientProvider>,
    );
    const { result } = renderHook(() => usePendingInputDialogs(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });

    await waitFor(() => expect(useLoopPopupHold.getState().board).toBe(true));
    expect(result.current.currentAskUserQuestionSubject).toBeNull();

    const cardAInput = screen.getByLabelText('Your answer') as HTMLInputElement;
    fireEvent.change(cardAInput, { target: { value: 'Use Postgres' } });
    cardAInput.focus();
    expect(document.activeElement).toBe(cardAInput);

    // A second agent's question arrives — never opens the app-wide modal,
    // and card A's draft and focus survive.
    act(() => {
      mockUseNeedsYouItems.mockReturnValue([itemFor('agent-a', 'PAN-1'), itemFor('agent-b', 'PAN-2')]);
      useDashboardStore.setState({
        agentsById: {
          'agent-a': { id: 'agent-a', issueId: 'PAN-1', status: 'running', pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: questionFor('agent-a', 'PAN-1') },
          'agent-b': { id: 'agent-b', issueId: 'PAN-2', status: 'running', pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: questionFor('agent-b', 'PAN-2') },
        },
      } as Parameters<typeof useDashboardStore.setState>[0]);
    });

    expect(result.current.currentAskUserQuestionSubject).toBeNull();
    const inputsAfter = screen.getAllByLabelText('Your answer') as HTMLInputElement[];
    expect(document.activeElement).toBe(cardAInput);
    expect(inputsAfter[0].value).toBe('Use Postgres');

    act(() => useDashboardStore.getState().openIssue('PAN-1'));
    await waitFor(() => expect(useLoopPopupHold.getState().board).toBe(false));

    // Closing the drawer again re-applies the hold; unmounting the strip
    // then clears it regardless of the drawer's state.
    act(() => useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } } as Parameters<typeof useDashboardStore.setState>[0]));
    await waitFor(() => expect(useLoopPopupHold.getState().board).toBe(true));
    unmountStrip();
    expect(useLoopPopupHold.getState().board).toBe(false);
  });

  it('an agent waiting at a menu that cannot be quoted gets its terminal, and no text box that would type into it (PAN-8026)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => Response.json(String(input).includes('/output') ? { output: 'Pick one:\n1. Yes' } : [])));
    try {
      const asking: NeedsYouItem = {
        key: 'issue:PAN-4399', kind: 'pending-input', title: 'PAN-4399', ask: 'Waiting at a menu', issueId: 'PAN-4399', open: vi.fn(),
        subject: { agentId: 'agent-pan-4399', source: 'agent', issueId: 'PAN-4399', kinds: ['paneQuestion'], permissionRequestIds: [], since: '' },
      };
      mockUseNeedsYouItems.mockReturnValue([asking]);
      seedDashboardStore({
        ...INITIAL_READ_MODEL_STATE,
        issuesRaw: [makeIssue()],
        derivedIssueStateByIssueId: { 'PAN-4399': { issueId: 'PAN-4399', state: 'working', attention: 'needs-you' } as DerivedIssueState },
      } as Parameters<typeof seedDashboardStore>[0]);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <NeedsYouStrip onOpenIssue={vi.fn()} />
        </QueryClientProvider>,
      );
      expect(await screen.findByText(/Pick one:/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Open the terminal' })).toBeInTheDocument();
      expect(screen.queryByRole('textbox')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('strip-routing.ac6: the more button reads "+N more on Home" and opens Home for the project of Work (PAN-8037)', () => {
    const items: NeedsYouItem[] = Array.from({ length: 8 }, (_, i) => ({
      key: `agent:agent-${i}`,
      kind: 'pending-input',
      title: `Item ${i}`,
      projectKey: 'overdeck',
      ask: 'Waiting',
      open: vi.fn(),
    }));
    mockUseNeedsYouItems.mockReturnValue(items);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <NeedsYouStrip onOpenIssue={vi.fn()} project="overdeck" />
      </QueryClientProvider>,
    );

    const moreButton = screen.getByTestId('needs-you-strip-more');
    expect(moreButton).toHaveTextContent('+2 more on Home');

    fireEvent.click(moreButton);
    expect(`${window.location.pathname}${window.location.search}`).toBe('/?project=overdeck');
  });
});

/** PAN-6511 (WI-6, D-10, strip-work-filter): Work owns project/search; the strip only reads them. */
describe('NeedsYouStrip — filtered by Work project and search (PAN-6511)', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  function twoProjectItems(): NeedsYouItem[] {
    return [
      { key: 'agent:overdeck-1', kind: 'pending-input', title: 'Fix the Board header', ask: 'Waiting', open: vi.fn(), projectKey: 'overdeck' },
      { key: 'agent:ops-1', kind: 'pending-input', title: 'Rotate keys', ask: 'Waiting', open: vi.fn(), projectKey: 'ops' },
    ];
  }

  it('strip-work-filter.ac1: a project filter keeps only that project\'s item', () => {
    mockUseNeedsYouItems.mockReturnValue(twoProjectItems());
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <NeedsYouStrip onOpenIssue={vi.fn()} project="ops" />
      </QueryClientProvider>,
    );

    expect(screen.getAllByTestId('needs-you-strip-row')).toHaveLength(1);
    expect(screen.getByTestId('needs-you-strip-count')).toHaveTextContent('1');
    expect(screen.getByText('Rotate keys')).toBeInTheDocument();
    expect(screen.queryByText('Fix the Board header')).toBeNull();
  });

  it('strip-work-filter.ac2: a search filter keeps only the matching item; no filter shows both', () => {
    mockUseNeedsYouItems.mockReturnValue(twoProjectItems());
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <NeedsYouStrip onOpenIssue={vi.fn()} query="rotate" />
      </QueryClientProvider>,
    );

    expect(screen.getAllByTestId('needs-you-strip-row')).toHaveLength(1);
    expect(screen.getByText('Rotate keys')).toBeInTheDocument();
    expect(screen.queryByText('Fix the Board header')).toBeNull();

    rerender(
      <QueryClientProvider client={qc}>
        <NeedsYouStrip onOpenIssue={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(screen.getAllByTestId('needs-you-strip-row')).toHaveLength(2);
    expect(screen.getByTestId('needs-you-strip-count')).toHaveTextContent('2');
  });
});
