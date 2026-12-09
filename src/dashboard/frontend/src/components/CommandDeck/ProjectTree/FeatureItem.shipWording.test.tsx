import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { DialogProvider } from '../../DialogProvider';
import { FeatureItem } from './FeatureItem';
import type { ProjectFeature, ProjectFeatureResourceIdentifiers } from './ProjectNode';
import { useDashboardStore } from '../../../lib/store';
import type { Issue } from '../../../types';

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
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('an approved, green, mergeable PR reads "Ready to merge"', () => {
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

    expect(screen.getByText('Ready to merge')).toBeInTheDocument();
  });

  it('a merged issue reads "Merged · needs close-out", not "Ready to merge"', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': { issueId: 'PAN-1', state: 'merged' },
      },
    });

    renderFeature(<FeatureItem feature={makeFeature()} isSelected={false} onSelect={() => {}} />);

    expect(screen.getByText('Merged · needs close-out')).toBeInTheDocument();
    expect(screen.queryByText('Ready to merge')).toBeNull();
  });

  it('post_merge_limbo membership with a derived working state reads "Merged · needs close-out"', () => {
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

    expect(screen.getByText('Merged · needs close-out')).toBeInTheDocument();
  });
});
