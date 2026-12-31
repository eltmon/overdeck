import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import type { SessionNode as SessionNodeType } from '@overdeck/contracts';
import { DialogProvider } from '../../DialogProvider';
import { FeatureItem, isWorkOrSpecialistSession, pickBestSession } from './FeatureItem';
import type { ProjectFeature } from './ProjectNode';
import { refreshDashboardState } from '../../../lib/refresh-dashboard-state';
import { useDashboardStore } from '../../../lib/store';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';

vi.mock('lucide-react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('lucide-react')>();
  return {
    ...actual,
    ChevronRight: (props: Record<string, unknown>) => <svg data-testid="chevron-right" {...props} />,
    ChevronDown: (props: Record<string, unknown>) => <svg data-testid="chevron-down" {...props} />,
    Loader2: () => <svg data-testid="loader" />,
    AlertTriangle: () => <svg data-testid="alert" />,
    CheckCircle2: () => <svg data-testid="check" />,
    Circle: () => <svg data-testid="circle" />,
    Eye: () => <svg data-testid="eye" />,
    Layers: () => <svg data-testid="layers" />,
    GitMerge: () => <svg data-testid="merge" />,
    GitBranch: () => <svg data-testid="git-branch" />,
    BookText: () => <svg data-testid="book-text" />,
    FileText: () => <svg data-testid="file-text" />,
    Bug: () => <svg data-testid="bug" />,
    Container: () => <svg data-testid="container" />,
    Radio: () => <svg data-testid="radio" />,
    Workflow: () => <svg data-testid="workflow" />,
    MessageSquare: () => <svg data-testid="message-square" />,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQueryClient: () => ({ invalidateQueries: vi.fn(), refetchQueries: vi.fn() }),
    useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  };
});

vi.mock('../../deft/queries', () => ({ useDeftIssueSummary: () => ({ isDeft: false, summary: null, isLoading: false }) }));
vi.mock('../../shared/ModelPicker/ModelPicker', () => ({
  useAvailableModels: () => ({ groups: [] }),
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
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

vi.mock('./SessionNode', () => ({
  SessionNode: ({ session, isSelected, onClick, subtitle, onToggleExpand }: {
    session: SessionNodeType;
    isSelected?: boolean;
    onClick?: () => void;
    subtitle?: string;
    onToggleExpand?: () => void;
  }) => (
    <>
      <button
        data-testid={`session-${session.sessionId}`}
        data-selected={isSelected ? 'true' : 'false'}
        onClick={onClick}
      >
        {session.sessionId}
      </button>
      {subtitle && <span data-testid={`subtitle-${session.sessionId}`}>{subtitle}</span>}
      {onToggleExpand && (
        <button data-testid={`expand-${session.sessionId}`} onClick={onToggleExpand}>expand</button>
      )}
    </>
  ),
}));

vi.mock('../styles/command-deck.module.css', () => ({
  default: {
    spinning: 'spinning',
    featureItemWrapper: 'featureItemWrapper',
    featureItemWrapperSelected: 'featureItemWrapperSelected',
    featureItemWrapperError: 'featureItemWrapperError',
    featureItemRow: 'featureItemRow',
    featureItemCaret: 'featureItemCaret',
    featureItem: 'featureItem',
    featureItemSelected: 'featureItemSelected',
    featureStatus: 'featureStatus',
    featureId_sidebar: 'featureId_sidebar',
    featureLabel: 'featureLabel',
    featureLabelUntitled: 'featureLabelUntitled',
    featureCost: 'featureCost',
    sessionList: 'sessionList',
    sessionNode: 'sessionNode',
    sessionNodeSelected: 'sessionNodeSelected',
    sessionToggleSlot: 'sessionToggleSlot',
    sessionDotSlot: 'sessionDotSlot',
    sessionIconSlot: 'sessionIconSlot',
    sessionLabel: 'sessionLabel',
    sessionModel: 'sessionModel',
    sessionStatus: 'sessionStatus',
  },
}));

function makeFeature(overrides?: Partial<ProjectFeature>): ProjectFeature {
  return {
    issueId: 'PAN-821',
    title: 'Test Feature',
    projectName: 'test-project',
    branch: 'feature/pan-821',
    status: 'has_state',
    stateLabel: 'In Progress',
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

function makeSession(overrides?: Partial<SessionNodeType>): SessionNodeType {
  return {
    type: 'work',
    sessionId: 'agent-pan-821',
    model: 'claude-sonnet-4-6',
    startedAt: new Date().toISOString(),
    duration: 120,
    status: 'running',
    presence: 'active',
    ...overrides,
  };
}

/**
 * PAN-3917: "ready to merge" is the derived issue state, so a test that wants a
 * merge-ready row seeds the store instead of setting a flag on the feature.
 */
function markReady(issueId = 'PAN-821') {
  useDashboardStore.setState({
    derivedIssueStateByIssueId: { [issueId]: { issueId, state: 'ready' } },
  });
}

function renderFeature(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['conversations'], []); // Read, so the unfolded row shows its rows (PAN-8276).
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>{ui}</DialogProvider>
    </QueryClientProvider>,
  );
}

function openFeatureContextMenu() {
  const featureRow = screen.getByText('Test Feature').closest('a');
  expect(featureRow).not.toBeNull();
  fireEvent.contextMenu(featureRow!);
  return screen.getByRole('menu');
}

// ─── pickBestSession ──────────────────────────────────────────────────────────

describe('isWorkOrSpecialistSession', () => {
  it.each(['work', 'knowledge', 'strike', 'planning', 'review', 'reviewer', 'test', 'ship', 'merge'])(
    'returns true for %s sessions',
    (type) => {
      expect(isWorkOrSpecialistSession({ type } as SessionNodeType)).toBe(true);
    },
  );

  it('returns false for non-work and non-specialist sessions', () => {
    expect(isWorkOrSpecialistSession({ type: 'legacy' } as SessionNodeType)).toBe(false);
  });
});

describe('pickBestSession', () => {
  it('returns null for empty sessions', () => {
    expect(pickBestSession([])).toBeNull();
  });

  it('prefers active over idle', () => {
    const sessions = [
      makeSession({ sessionId: 'idle-1', presence: 'idle' }),
      makeSession({ sessionId: 'active-1', presence: 'active' }),
    ];
    expect(pickBestSession(sessions)).toBe('active-1');
  });

  it('prefers idle over ended', () => {
    const sessions = [
      makeSession({ sessionId: 'ended-1', presence: 'ended' }),
      makeSession({ sessionId: 'idle-1', presence: 'idle' }),
    ];
    expect(pickBestSession(sessions)).toBe('idle-1');
  });

  it('among active prefers work > review > test', () => {
    const sessions = [
      makeSession({ sessionId: 'test-1', type: 'test', presence: 'active' }),
      makeSession({ sessionId: 'review-1', type: 'review', presence: 'active' }),
      makeSession({ sessionId: 'work-1', type: 'work', presence: 'active' }),
    ];
    expect(pickBestSession(sessions)).toBe('work-1');
  });

  it('falls back to most recent when presence and type are equal', () => {
    const sessions = [
      makeSession({ sessionId: 'older', startedAt: '2024-01-01T00:00:00Z' }),
      makeSession({ sessionId: 'newer', startedAt: '2024-06-01T00:00:00Z' }),
    ];
    expect(pickBestSession(sessions)).toBe('newer');
  });
});

// ─── FeatureItem rendering ────────────────────────────────────────────────────

describe('FeatureItem', () => {
  beforeEach(() => {
    localStorage.clear();
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      tasksViewerIssueId: null,
      prdViewerIssueId: null,
      xbriefViewerIssueId: null,
      derivedIssueStateByIssueId: {},
    });
    vi.restoreAllMocks();
    vi.mocked(refreshDashboardState).mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
    })));
  });

  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('shows the read-only order-book position before the issue id only for members', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/orders') return Response.json({ books: [{
        id: 'active-book', name: 'Active campaign', status: 'running',
        settings: { laneAConcurrency: 2, posture: 'open' },
        items: [{ issue: 'PAN-821', lane: 'B', order: 11, prereqs: [], reVerify: false, addedAt: '2026-07-18T00:00:00.000Z', addedBy: 'operator' }],
        createdAt: '2026-07-18T00:00:00.000Z', updatedAt: '2026-07-18T00:00:00.000Z',
      }] });
      return Response.json({ workspacePaths: [], localBranchNames: [], remoteBranchNames: [], tmuxSessionNames: [], prs: [], dockerContainerNames: [] });
    }));
    const { container } = renderFeature(<FeatureItem feature={makeFeature()} isSelected={false} onSelect={() => {}} />);

    const chip = await screen.findByRole('link', { name: 'B11 in order book Active campaign' });
    const issueId = screen.getByText('PAN-821');
    expect(chip).toHaveAttribute('href', '/backlog/orders?book=active-book');
    expect(chip).toHaveTextContent('B11');
    expect(chip).not.toHaveTextContent('· book');
    expect(chip).not.toHaveTextContent('Active campaign');
    expect(chip.compareDocumentPosition(issueId) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector('[data-section="OrderBookIssueChip"]')).toBe(chip);
  });

  // PAN-3917: the pause gate is an agent fact, not a pane fact, so a session
  // node no longer mirrors it and the feature row shows no paused badge.
  it('shows no paused badge, because a session node carries no pause gate', () => {
    const view = renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [makeSession()] })}
        isSelected={false}
        onSelect={() => {}}
        onUnpauseSession={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('feature-paused')).toBeNull();
  });

  it('unfolds with the arrow also without sessions (PAN-8027)', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature({ stateLabel: 'Done' })}
        isSelected={false}
        onSelect={() => {}}
        onOpenFullPage={() => {}}
      />,
    );
    expect(screen.getAllByText('PAN-821')[0]).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Full page' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand details' }));
    expect(screen.getByRole('button', { name: 'Full page' })).toBeInTheDocument();
  });

  it('carries the full title in the title attribute for a 120-character title', () => {
    const longTitle = 'A'.repeat(120);
    renderFeature(
      <FeatureItem
        feature={makeFeature()}
        title={longTitle}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByText(longTitle)).toHaveAttribute('title', longTitle);
  });

  // PAN-4198 D6: the registry's `wipe` entry is retired (RETIREMENT_AUDIT row
  // "wipe" → resetIssue). Cancel issue now carries what this case checks: a
  // Danger row appears once, and it goes through the typed-confirmation dialog
  // rather than the legacy window.confirm / onDeepWipe path.
  it('renders the grouped issue menu and routes a Danger action through typed confirmation', async () => {
    const onDeepWipe = vi.fn();
    const windowConfirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderFeature(
      <FeatureItem
        feature={makeFeature()}
        title="Test Feature"
        isSelected={false}
        onSelect={() => {}}
        onDeepWipe={onDeepWipe}
      />,
    );

    const menu = openFeatureContextMenu();
    expect(menu).toHaveAttribute('data-section', 'FeatureContextMenu (issue-row right-click)');
    expect(screen.getByText('Issue actions')).toBeInTheDocument();
    expect(screen.getByText('Queued for plan')).toBeInTheDocument();
    expect(screen.getByText('Next step')).toBeInTheDocument();
    // PAN-4198 (FR-1/FR-4): only sections with an enabled row render. A queued
    // issue with no workspace offers Plan and start… as its Next step and Cancel issue in
    // Danger. Actions has only Run on Deft, which every unmerged issue offers (PAN-4849).
    expect(within(menu).getByText('Run on Deft')).toBeInTheDocument();
    for (const section of ['Communicate', 'Inspect']) {
      expect(within(menu).queryByText(section), section).not.toBeInTheDocument();
    }

    const danger = screen.getByRole('menuitem', { name: 'Danger' });
    expect(danger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('issue-action-cancel')).not.toBeInTheDocument();

    fireEvent.click(danger);
    expect(danger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('menuitem', { name: 'Cancel issue' })).toHaveLength(1);

    fireEvent.click(screen.getByRole('menuitem', { name: 'Cancel issue' }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(screen.getByLabelText('Confirmation text')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel issue' })).toBeDisabled();
    expect(windowConfirm).not.toHaveBeenCalled();
    expect(onDeepWipe).not.toHaveBeenCalled();
  });

  it('renders session utilities under This session with their existing conditions', () => {
    const onOpenStateDir = vi.fn();
    const onViewJsonl = vi.fn();
    const view = renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [makeSession({ hasJsonl: true })] })}
        title="Test Feature"
        isSelected={false}
        onSelect={() => {}}
        onOpenStateDir={onOpenStateDir}
        onViewJsonl={onViewJsonl}
      />,
    );

    openFeatureContextMenu();
    // PAN-4198 (D13): session utilities live behind a collapsed Debug disclosure.
    expect(screen.queryByTestId('non-issue-action-openStateDir')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Debug' }));
    expect(screen.getByTestId('non-issue-action-openStateDir')).toBeInTheDocument();
    expect(screen.getByTestId('non-issue-action-viewJsonl')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open State Dir' }));
    expect(onOpenStateDir).toHaveBeenCalledWith('agent-pan-821');

    openFeatureContextMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Debug' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'View JSONL' }));
    expect(onViewJsonl).toHaveBeenCalledWith('agent-pan-821');

    view.unmount();
    const noJsonlView = renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [makeSession({ hasJsonl: false })] })}
        title="Test Feature"
        isSelected={false}
        onSelect={() => {}}
        onOpenStateDir={onOpenStateDir}
        onViewJsonl={onViewJsonl}
      />,
    );
    openFeatureContextMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Debug' }));
    expect(screen.getByTestId('non-issue-action-openStateDir')).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Open State Dir' })).toBeInTheDocument();
    expect(screen.queryByTestId('non-issue-action-viewJsonl')).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'View JSONL' })).not.toBeInTheDocument();

    noJsonlView.unmount();
    renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [] })}
        title="Test Feature"
        isSelected={false}
        onSelect={() => {}}
        onOpenStateDir={onOpenStateDir}
        onViewJsonl={onViewJsonl}
      />,
    );
    openFeatureContextMenu();
    expect(screen.queryByRole('menuitem', { name: 'Debug' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('non-issue-action-openStateDir')).not.toBeInTheDocument();
    expect(screen.queryByTestId('non-issue-action-viewJsonl')).not.toBeInTheDocument();
  });

  it('renders a muted untitled placeholder when title is empty', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature()}
        title="   "
        isSelected={false}
        onSelect={() => {}}
      />,
    );

    const placeholder = screen.getByText('(untitled)');
    expect(placeholder).toBeInTheDocument();
    expect(placeholder).toHaveClass('featureLabelUntitled');
    expect(screen.getByText('PAN-821')).toBeInTheDocument();
  });

  it('does not duplicate the issue id when title is missing', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature()}
        title=""
        isSelected={false}
        onSelect={() => {}}
      />,
    );

    expect(screen.getAllByText('PAN-821')).toHaveLength(1);
    expect(screen.getByText('(untitled)')).toBeInTheDocument();
  });

  it('shows caret when sessions are present', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [makeSession()], stateLabel: 'Done' })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByTestId('chevron-right')).toBeInTheDocument();
  });

  it('shows an activity tooltip for aggregate session state', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature({
          sessions: [
            makeSession({ sessionId: 'work-1', type: 'work', duration: 2280, status: 'running', presence: 'active' }),
            makeSession({ sessionId: 'review-1', type: 'reviewer', status: 'error', presence: 'ended' }),
            makeSession({ sessionId: 'review-2', type: 'reviewer', status: 'stopped', presence: 'ended' }),
          ],
        })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    // Redesign (PAN-1779): the aggregate activity tooltip lives on the issue
    // id, and since PAN-8031 only there.
    expect(screen.getByText('PAN-821')).toHaveAttribute('title', '1 work agent running 38m, 1 review error, 1 reviewer stopped');
  });

  it('says the derived state and never the raw Allocated stateLabel', () => {
    localStorage.setItem('mc-feature-expanded:PAN-821', 'true');
    renderFeature(
      <FeatureItem
        // PAN-7130: "Working" needs a live agent; a live session supplies one.
        feature={makeFeature({ stateLabel: 'Allocated', state: 'working', sessions: [makeSession()] })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByTestId('issue-state-words')).toHaveTextContent(/^Building$/);
    expect(screen.queryByText('Allocated')).not.toBeInTheDocument();
  });

  it('says once that the issue waits for the merge, and offers no merge (PAN-8031)', () => {
    markReady();
    renderFeature(
      <FeatureItem
        feature={makeFeature({ state: 'ready' })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getAllByText('Approved, waits for the merge')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^merge/i })).toBeNull();
  });

  it('falls back to Merged for a null state with pipelineBucket post_merge_limbo', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature({ state: null, pipelineBucket: 'post_merge_limbo' })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByTestId('issue-state-words')).toHaveTextContent(/^Merged$/);
  });

  it('toggles expansion when caret is clicked', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [makeSession()], stateLabel: 'Done' })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    const caret = screen.getByTestId('chevron-right');
    fireEvent.click(caret);
    expect(screen.getByTestId('chevron-down')).toBeInTheDocument();
    expect(screen.getByTestId('session-agent-pan-821')).toBeInTheDocument();
  });

  // PAN-4123: the server sends convoy reviewer nodes only when the current run
  // launched the convoy. The tree renders exactly what it is sent: four lanes
  // under the review row for a Full run, none for a Quick run.
  it.each([
    ['Full run', ['correctness', 'security', 'performance', 'requirements'], '4 reviewers · clean'],
    ['Quick run', [], undefined],
  ] as const)('renders the convoy lanes the server sends for a %s', (_label, roles, subtitle) => {
    const reviewId = 'agent-pan-821-review';
    renderFeature(
      <FeatureItem
        feature={makeFeature({
          sessions: [
            makeSession({ sessionId: reviewId, type: 'review', status: 'stopped', presence: 'ended' }),
            ...roles.map(role => makeSession({
              sessionId: `${reviewId}-${role}`, type: 'reviewer', role, status: 'stopped', presence: 'ended',
            })),
          ],
          stateLabel: 'Done',
        })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId('chevron-right'));
    fireEvent.click(screen.getByTestId(`expand-${reviewId}`));

    expect(screen.getByTestId(`session-${reviewId}`)).toBeInTheDocument();
    const lanes = screen.queryAllByTestId(new RegExp(`^session-${reviewId}-`));
    expect(lanes.map(lane => lane.textContent)).toEqual(roles.map(role => `${reviewId}-${role}`));
    if (subtitle) expect(screen.getByTestId(`subtitle-${reviewId}`)).toHaveTextContent(subtitle);
    else expect(screen.queryByTestId(`subtitle-${reviewId}`)).not.toBeInTheDocument();
  });

  it('collapses when caret is clicked again', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [makeSession()], stateLabel: 'Done' })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId('chevron-right'));
    fireEvent.click(screen.getByTestId('chevron-down'));
    expect(screen.queryByTestId('session-agent-pan-821')).not.toBeInTheDocument();
  });

  it('calls onSelect when row is clicked, and does not unfold it (PAN-8027)', () => {
    const onSelect = vi.fn();
    const { container } = renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [makeSession()], stateLabel: 'Done' })}
        isSelected={false}
        onSelect={onSelect}
      />,
    );
    fireEvent.click(screen.getAllByText('PAN-821')[0]!);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-component="feature-item"]')).toHaveAttribute('data-density', 'rail');
    expect(localStorage.getItem('mc-feature-expanded:PAN-821')).toBeNull();
  });

  it('does not auto-select a session when the issue row is clicked', () => {
    const onSelect = vi.fn();
    const onSelectSession = vi.fn();
    const sessions = [
      makeSession({ sessionId: 'idle-1', presence: 'idle' }),
      makeSession({ sessionId: 'active-1', presence: 'active' }),
    ];
    renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions })}
        isSelected={false}
        onSelect={onSelect}
        onSelectSession={onSelectSession}
      />,
    );
    fireEvent.click(screen.getAllByText('PAN-821')[0]!);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelectSession).not.toHaveBeenCalled();
  });

  it('does not call onSelectSession when row is clicked and no sessions exist', () => {
    const onSelect = vi.fn();
    const onSelectSession = vi.fn();
    renderFeature(
      <FeatureItem
        feature={makeFeature()}
        isSelected={false}
        onSelect={onSelect}
        onSelectSession={onSelectSession}
      />,
    );
    fireEvent.click(screen.getAllByText('PAN-821')[0]!);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelectSession).not.toHaveBeenCalled();
  });

  it('calls onSelectSession when a session node is clicked', () => {
    const onSelectSession = vi.fn();
    const sessions = [
      makeSession({ sessionId: 'sess-a' }),
      makeSession({ sessionId: 'sess-b' }),
    ];
    renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions, stateLabel: 'Done' })}
        isSelected={false}
        onSelect={() => {}}
        onSelectSession={onSelectSession}
      />,
    );
    fireEvent.click(screen.getByTestId('chevron-right'));
    fireEvent.click(screen.getByTestId('session-sess-b'));
    expect(onSelectSession).toHaveBeenCalledWith('PAN-821', 'sess-b');
  });

  it('persists expansion state to localStorage', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [makeSession()], stateLabel: 'Done' })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId('chevron-right'));
    expect(localStorage.getItem('mc-feature-expanded:PAN-821')).toBe('true');
    fireEvent.click(screen.getByTestId('chevron-down'));
    expect(localStorage.getItem('mc-feature-expanded:PAN-821')).toBeNull();
  });

  it('grows the rail to cockpit, and its "Full page" opens the project tab (PAN-8027)', () => {
    const onSelect = vi.fn();
    const onOpenFullPage = vi.fn();
    const { container } = renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [makeSession()], stateLabel: 'Done' })}
        isSelected={false}
        onSelect={onSelect}
        onOpenFullPage={onOpenFullPage}
      />,
    );
    const issueView = () => container.querySelector('[data-component="feature-item"]');
    expect(issueView()).toHaveAttribute('data-density', 'rail');

    fireEvent.click(screen.getByTestId('chevron-right'));
    expect(issueView()).toHaveAttribute('data-density', 'cockpit');
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Full page' }));
    expect(onOpenFullPage).toHaveBeenCalledTimes(1);
    expect(issueView()).toHaveAttribute('data-density', 'cockpit');
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('chevron-down'));
    expect(issueView()).toHaveAttribute('data-density', 'rail');
  });

  it('is one link to the issue; the row menu opens on the title and not on the number (PAN-8072)', () => {
    const onSelect = vi.fn();
    renderFeature(<FeatureItem feature={makeFeature({ sessions: [makeSession()], stateLabel: 'Done' })} isSelected={false} onSelect={onSelect} title="Test Feature" />);
    const link = screen.getByText('Test Feature').closest('a')!;
    expect(link).toHaveAttribute('href', '/issues/PAN-821');
    expect(screen.getByText('PAN-821').closest('a')).toBe(link);
    fireEvent.click(link, { ctrlKey: true });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(onSelect).toHaveBeenCalledTimes(1);

    expect(fireEvent.contextMenu(screen.getByText('PAN-821'))).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
    openFeatureContextMenu();
  });

  it('restores expansion state from localStorage on mount', () => {
    localStorage.setItem('mc-feature-expanded:PAN-821', 'true');
    renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [makeSession()], stateLabel: 'Done' })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByTestId('chevron-down')).toBeInTheDocument();
    expect(screen.getByTestId('session-agent-pan-821')).toBeInTheDocument();
  });

  it('does not auto-expand on mount when localStorage has no entry for terminal states', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions: [makeSession()], stateLabel: 'Done' })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByTestId('chevron-right')).toBeInTheDocument();
    expect(screen.queryByTestId('session-agent-pan-821')).not.toBeInTheDocument();
  });

  it('highlights selected session', () => {
    const sessions = [
      makeSession({ sessionId: 'sess-a' }),
      makeSession({ sessionId: 'sess-b' }),
    ];
    renderFeature(
      <FeatureItem
        feature={makeFeature({ sessions, stateLabel: 'Done' })}
        isSelected={false}
        onSelect={() => {}}
        selectedSessionId="sess-b"
      />,
    );
    fireEvent.click(screen.getByTestId('chevron-right'));
    expect(screen.getByTestId('session-sess-a')).toHaveAttribute('data-selected', 'false');
    expect(screen.getByTestId('session-sess-b')).toHaveAttribute('data-selected', 'true');
  });

  it('renders issue-linked conversations as child rows with links to /conv/<id>', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature({
          sessions: [],
          resourceSources: ['conversation'],
          resourceDetails: {
            hasWorkspace: false,
            localBranchCount: 0,
            remoteBranchCount: 0,
            tmuxSessionCount: 0,
            prs: [],
            hasXbrief: false,
            hasTasks: false,
            dockerContainerCount: 0,
            conversations: [
              { id: 42, name: 'conv-pan-821', title: 'My conv', status: 'active' },
              { id: 43, name: 'conv-pan-821-2', title: null, status: 'ended' },
            ],
          },
        })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );

    const activeLink = screen.getByTestId('conversation-42');
    expect(activeLink).toHaveAttribute('href', '/conv/42');
    expect(activeLink).toHaveTextContent('My conv');
    // The row shares .sessionNode's grid with agent session rows, so it must
    // emit the same leading caret and dot slots or the label lands in the 12px
    // dot column and the status chip paints over the id.
    expect(activeLink.children).toHaveLength(6);
    expect(activeLink.children[0]).toHaveClass('sessionToggleSlot');
    expect(activeLink.children[1]).toHaveClass('sessionDotSlot');
    expect(activeLink.children[2]).toHaveClass('sessionIconSlot');
    expect(activeLink.children[3]).toHaveClass('sessionLabel');
    expect(activeLink.children[4]).toHaveClass('sessionStatus');
    expect(activeLink.children[5]).toHaveClass('sessionModel');

    const endedLink = screen.getByTestId('conversation-43');
    expect(endedLink).toHaveAttribute('href', '/conv/43');
    expect(endedLink).toHaveTextContent('Conversation');
  });

  it('shows the expand caret for an issue with conversations but no sessions', () => {
    renderFeature(
      <FeatureItem
        feature={makeFeature({
          stateLabel: 'Done',
          sessions: [],
          resourceSources: ['conversation'],
          resourceDetails: {
            hasWorkspace: false,
            localBranchCount: 0,
            remoteBranchCount: 0,
            tmuxSessionCount: 0,
            prs: [],
            hasXbrief: false,
            hasTasks: false,
            dockerContainerCount: 0,
            conversations: [{ id: 7, name: 'conv-pan-821', title: 'Only conv', status: 'active' }],
          },
        })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );

    expect(screen.queryByTestId('conversation-7')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand sessions' }));
    const link = screen.getByTestId('conversation-7');
    expect(link).toHaveAttribute('href', '/conv/7');
    expect(link).toHaveTextContent('Only conv');
  });
});

/**
 * PAN-2765 — a wait can be buried a level down in the tree. The issue row must
 * say so without the operator expanding it, which is how the live PAN-2760
 * planning question went unseen.
 */
describe('FeatureItem needs-attention shading', () => {
  let fetchControl: ReturnType<typeof installStrictFetchMock>;

  beforeEach(() => {
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method !== 'GET') return undefined;
      if (url === '/api/settings/available-models') return Response.json({ models: [] });
      if (url === '/api/merge-train/generations?view=members') return Response.json([]);
      if (url === '/api/orders') return Response.json({ books: [] });
      if (url === '/api/conversations') return Response.json([]);
      if (url === '/api/workspaces/PAN-821') return Response.json({});
      if (url.startsWith('/api/review/PAN-821/') || url.startsWith('/api/issues/PAN-821/')) {
        return Response.json({});
      }
      return undefined;
    });
  });

  afterEach(async () => {
    await fetchControl.assertNoUnexpectedRequests();
    vi.unstubAllGlobals();
  });

  it('shades the issue row when a descendant session awaits input', () => {
    const { container } = renderFeature(
      <FeatureItem
        feature={makeFeature({
          sessions: [makeSession({ type: 'planning', sessionId: 'planning-pan-821', awaitingInput: true })],
        })}
      />,
    );

    expect(container.querySelector('[data-needs-attention="true"]')).not.toBeNull();
  });

  it('does not shade the issue row when no descendant awaits input', () => {
    const { container } = renderFeature(
      <FeatureItem feature={makeFeature({ sessions: [makeSession()] })} />,
    );

    expect(container.querySelector('[data-needs-attention="true"]')).toBeNull();
  });
});

describe('FeatureItem compact collapsed row (PAN-5293 F-D16)', () => {
  beforeEach(() => {
    localStorage.clear();
    useDashboardStore.setState({ derivedIssueStateByIssueId: {}, issuesRaw: [] } as Parameters<typeof useDashboardStore.setState>[0]);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads stage · model · progress in words', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'PAN-821': { issueId: 'PAN-821', state: 'working' } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderFeature(
      <FeatureItem
        feature={makeFeature({
          stateLabel: 'Todo',
          sessions: [
            makeSession({ sessionId: 'old', model: 'claude-sonnet-4-6', startedAt: '2026-11-14T00:00:00.000Z' }),
            makeSession({ sessionId: 'new', model: 'claude-opus-5-5', startedAt: '2026-11-15T00:00:00.000Z' }),
          ],
          taskTotals: { total: 8, closed: 3, inProgress: 1, lastUpdated: null },
        })}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByTestId('issue-state-words')).toHaveTextContent(/^Building$/);
    expect(screen.getByTestId('issue-state-extra')).toHaveTextContent('opus-5-5 · 3 of 8 items');
  });

  it('has the dot, the title and the cost on its first line, and the issue ID before the words on its second (PAN-7480)', () => {
    renderFeature(<FeatureItem feature={makeFeature({ stateLabel: 'Todo' })} title="Keep the draft" cost={1.5} isSelected={false} onSelect={() => {}} />);
    const line = (element: HTMLElement) => element.parentElement!;
    const first = line(screen.getByTestId('issue-row-dot'));
    expect(first).toContainElement(screen.getByText('Keep the draft'));
    expect(first.firstElementChild).toBe(screen.getByTestId('issue-row-dot'));
    expect(first).not.toHaveTextContent('PAN-821');
    const second = line(screen.getByTestId('issue-state-words'));
    expect(second.firstElementChild).toHaveTextContent('PAN-821');
    expect(second).not.toBe(first);
  });

  it.each([
    ['needs-you', { state: 'working', attention: 'needs-you' }, 'active'],
    ['working', { state: 'working' }, 'active'],
    ['rest', { state: 'working' }, 'idle'],
    ['rest', { state: 'working' }, 'ended'],
    ['done', { state: 'merged' }, 'ended'],
  ] as const)('the dot reads "%s" for %o with an agent that is %s (PAN-7480)', (dot, state, presence) => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-821': { issueId: 'PAN-821', ...state } }, agentRuntimeById: {} } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderFeature(<FeatureItem feature={makeFeature({ stateLabel: 'Todo', sessions: [makeSession({ presence })] })} isSelected={false} onSelect={() => {}} />);
    expect(screen.getByTestId('issue-row-dot')).toHaveAttribute('data-dot', dot);
  });

  it('starts with "Needs you" when the issue needs the operator', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'PAN-821': { issueId: 'PAN-821', state: 'working', attention: 'needs-you' } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderFeature(<FeatureItem feature={makeFeature({ stateLabel: 'Todo' })} isSelected={false} onSelect={() => {}} />);
    expect(screen.getByTestId('issue-state-words').textContent).toMatch(/^Needs you/);
  });

});
