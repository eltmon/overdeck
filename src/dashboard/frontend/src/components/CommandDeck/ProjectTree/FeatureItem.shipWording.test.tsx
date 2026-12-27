import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { DialogProvider } from '../../DialogProvider';
import { FeatureItem } from './FeatureItem';
import type { ProjectFeature, ProjectFeatureResourceIdentifiers } from './ProjectNode';
import type { SessionNode } from '@overdeck/contracts';
import { useDashboardStore } from '../../../lib/store';
import { useSessionActivityWords } from '../../../lib/useSessionActivityWords';
import type { DerivedIssueState, Issue } from '../../../types';

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQueryClient: () => ({ invalidateQueries: vi.fn(), refetchQueries: vi.fn() }),
    useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  };
});

vi.mock('../../shared/ModelPicker/ModelPicker', () => ({
  useAvailableModels: () => ({ groups: [] }),
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}));

vi.mock('../../../lib/refresh-dashboard-state', () => ({
  refreshDashboardState: vi.fn(),
}));

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({
    'Content-Type': 'application/json',
    'x-overdeck-csrf-token': 'test-csrf-token',
  })),
}));

vi.mock('../styles/command-deck.module.css', () => ({ default: {} }));

function makeFeature(overrides?: Partial<ProjectFeature>): ProjectFeature {
  return {
    issueId: 'PAN-1',
    title: 'Test Feature',
    projectName: 'test-project',
    branch: 'feature/pan-1',
    status: 'has_state',
    stateLabel: 'In Review',
    agentStatus: null,
    hasPlanning: true,
    hasPrd: true,
    hasState: true,
    isShadow: false,
    isRally: false,
    resourceSources: [],
    resourceDetails: {
      hasWorkspace: false,
      workspacePaths: [],
      localBranchCount: 0,
      localBranchNames: [],
      remoteBranchCount: 0,
      remoteBranchNames: [],
      tmuxSessionCount: 0,
      tmuxSessionNames: [],
      prs: [],
      hasXbrief: false,
      hasTasks: false,
      hasPrd: false,
      dockerContainerCount: 0,
      dockerContainerNames: [],
      conversations: [],
    },
    ...overrides,
  };
}

function renderFeature(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>{ui}</DialogProvider>
    </QueryClientProvider>,
  );
}

describe('FeatureItem ship-row wording (PAN-6349)', () => {
  beforeEach(() => {
    localStorage.clear();
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      tasksViewerIssueId: null,
      prdViewerIssueId: null,
      xbriefViewerIssueId: null,
      derivedIssueStateByIssueId: {},
      issuesRaw: [],
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        workspacePaths: [],
        localBranchNames: [],
        remoteBranchNames: [],
        tmuxSessionNames: [],
        prs: [],
        dockerContainerNames: [],
      } satisfies ProjectFeatureResourceIdentifiers),
    })));
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('an approved, green, mergeable PR waits for the merge', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'ready',
          pr: {
            url: 'https://github.com/eltmon/overdeck/pull/42',
            number: 42,
            reviewState: 'approved',
            checks: 'green',
            mergeable: true,
          },
        },
      },
    });

    renderFeature(<FeatureItem feature={makeFeature()} isSelected={false} onSelect={() => {}} />);

    expect(screen.getByTestId('issue-state-words')).toHaveTextContent(/^Approved, waits for the merge$/);
  });

  it.each<[string, DerivedIssueState['closeOut'], string, boolean]>([
    ['Merged', undefined, 'Merged. It is not known yet when the issue closes.', false],
    ['Merged, waits for a restart', { status: 'not-live' }, 'The running Overdeck does not have this change yet. After it does, the issue closes by itself.', false],
    ['Merged, closes by itself in 44 min', { status: 'scheduled', closesAt: new Date(2026, 11, 26, 17, 44).toISOString() }, 'Nothing to do. Overdeck looks every 5 minutes, so it can be a few minutes later.', false],
    ['Merged, not closed: no merged pull request finishes it', { status: 'held', reason: 'no merged pull request finishes it', details: 'Full.', needsYou: true }, 'Full. Overdeck looks again by itself.', true],
    ['Merged, close it yourself', { status: 'manual', details: 'Off.' }, 'Off. Use Close out in the Actions menu.', false],
  ])('a merged issue reads "%s", with the rest as its hover text (PAN-7452)', (text, closeOut, title, needsYou) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 26, 17, 0));
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': { issueId: 'PAN-1', state: 'merged', ...(closeOut ? { closeOut } : {}) },
      },
    });

    renderFeature(<FeatureItem feature={makeFeature()} isSelected={false} onSelect={() => {}} />);

    // An expanded row also has the badge of its state.
    const words = within(screen.getByTestId('issue-state-words')).getByText(text);
    expect(words).toHaveAttribute('title', title);
    expect(words.classList.contains('text-state-needs-you')).toBe(needsYou);
    expect(screen.queryByText('Ready to merge')).toBeNull();

    // An open page does not keep a time that is long over.
    vi.setSystemTime(new Date(2026, 11, 26, 18, 0));
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(screen.getByTestId('issue-state-words')).toHaveTextContent(closeOut?.status === 'scheduled' ? /^Merged$/ : text);
  });

  it('post_merge_limbo membership with a derived working state reads "Merged"', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': { issueId: 'PAN-1', state: 'working' },
      },
      issuesRaw: [{
        id: 'PAN-1',
        identifier: 'PAN-1',
        title: 'Test Feature',
        status: 'In Progress',
        priority: 2,
        labels: [],
        url: '',
        createdAt: '',
        updatedAt: '',
        pipelineMembership: { available: true, inPipeline: true, bucket: 'post_merge_limbo', labelDrift: null },
      } as Issue],
    });

    renderFeature(<FeatureItem feature={makeFeature()} isSelected={false} onSelect={() => {}} />);

    expect(screen.getByText('Merged')).toBeInTheDocument();
  });

  it('offers no decision on a row from before the server\'s start (PAN-7251)', () => {
    // As the server sends it: an old open PR and an old plan, no state, no agent.
    const over: Partial<ProjectFeature> = {
      status: 'idle', stateLabel: 'Ready to merge', state: null, pipelineBucket: 'planned_backlog',
      resourceDetails: { ...makeFeature().resourceDetails!, prs: [{ number: 42, title: 'Old', state: 'open', isDraft: false }] },
    };
    localStorage.setItem('mc-feature-expanded:PAN-1', 'true');
    const show = (feature: ProjectFeature) => {
      const { container } = renderFeature(<FeatureItem feature={feature} isSelected onSelect={vi.fn()} />);
      expect(screen.getByTestId('feature-badges')).toBeInTheDocument(); // Expanded: here the Merge button would be.
      return container;
    };
    const menuOf = (container: HTMLElement) => {
      // The menu belongs to the button with the issue's title, not to the fold arrow before it.
      const row = [...container.querySelectorAll('[data-section="Feature (issue) row"] button')].find((button) => button.textContent?.includes('PAN-1'));
      fireEvent.contextMenu(row!);
      const items = screen.getAllByRole('menuitem').map((item) => item.textContent);
      cleanup();
      return items;
    };

    const old = show(makeFeature({ ...over, kept: true }));
    expect(old.querySelector('[data-section="MergeButton"]')).toBeNull();
    expect(old.textContent).not.toMatch(/Needs you|Ready to merge/);
    // The menu depends on the issue, not on the row: the same as for a checked one.
    expect(menuOf(old)).toEqual(menuOf(show(makeFeature({ stateLabel: 'Idle' }))));

    // Only what the server knows now can offer a merge.
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'ready' } } });
    expect(show(makeFeature({ ...over, kept: true })).querySelector('[data-section="MergeButton"]')).not.toBeNull();
  });

  it('under an open issue each agent row says what PAN-7454 says, and the dot agrees (PAN-7480 FR-6)', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working', plan: { state: 'finalized' } } }, agentRuntimeById: {},
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const session = (extra: Partial<SessionNode>) => ({ model: 'claude-opus-5-5', startedAt: new Date().toISOString(), duration: 60, status: 'running', ...extra }) as SessionNode;
    const work = session({ sessionId: 'agent-pan-1', type: 'work', presence: 'active' });
    const planning = session({ sessionId: 'planning-pan-1', type: 'planning', role: 'plan', presence: 'ended', status: 'stopped' });
    renderFeature(<FeatureItem feature={makeFeature({ stateLabel: 'In Progress', sessions: [work, planning] })} isSelected={false} onSelect={() => {}} />);
    const wordsOf = (node: typeof work) => renderHook(() => useSessionActivityWords(node, 'PAN-1')).result.current;
    expect(wordsOf(work)).toEqual({ text: 'working', tone: 'live' });
    expect(wordsOf(planning).text).toMatch(/^ended/);
    const rows = document.querySelector('[data-component="feature-item"]')!;
    for (const node of [work, planning]) expect(within(rows as HTMLElement).getByText(wordsOf(node).text)).toBeInTheDocument();
    expect(screen.getByTestId('issue-row-dot')).toHaveAttribute('data-dot', 'working');
  });
});
