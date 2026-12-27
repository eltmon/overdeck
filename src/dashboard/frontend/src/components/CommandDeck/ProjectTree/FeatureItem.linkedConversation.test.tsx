/**
 * PAN-4734 WI-12: a linked machine's conversation under an issue (a Fly work
 * agent) opens /conv/@<env>/<name> and shows "linked" instead of a row id; a
 * local conversation still opens /conv/<id>.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { DialogProvider } from '../../DialogProvider';
import type { Conversation } from '../conversation-types';
import { FeatureItem } from './FeatureItem';
import type { ProjectFeature, ProjectFeatureResourceIdentifiers } from './ProjectNode';
import { useDashboardStore } from '../../../lib/store';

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

vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));

vi.mock('../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn() }));

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const ENV = '3f2c1b7e-9a4d-4c2b-8e1f-0a1b2c3d4e5f';

function makeFeature(conversations: ProjectFeature['resourceDetails']['conversations']): ProjectFeature {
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
    sessions: [],
    resourceSources: ['conversation'],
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
      conversations,
    },
  } as ProjectFeature;
}

function renderFeature(ui: ReactElement, conversations: Array<Partial<Conversation>> = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['conversations'], conversations);
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>{ui}</DialogProvider>
    </QueryClientProvider>,
  );
}

describe('FeatureItem linked conversation rows (PAN-4734)', () => {
  beforeEach(() => {
    localStorage.clear();
    useDashboardStore.setState({ derivedIssueStateByIssueId: {} });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        workspacePaths: [], localBranchNames: [], remoteBranchNames: [], tmuxSessionNames: [], prs: [], dockerContainerNames: [],
      } satisfies ProjectFeatureResourceIdentifiers),
    })));
  });

  it('links a linked conversation to /conv/@<env>/<name> and labels it linked', () => {
    const linkedName = `@${ENV}/20261102-1234`;
    renderFeature(
      <FeatureItem
        feature={makeFeature([
          { id: 42, name: 'conv-pan-821', title: 'Local conv', status: 'active' },
          { id: -7, name: linkedName, title: 'Work agent', status: 'active', origin: 'linked' },
        ])}
        isSelected={false}
        onSelect={() => {}}
      />,
    );

    const linked = screen.getByTestId(`conversation-${linkedName}`);
    expect(linked).toHaveAttribute('href', `/conv/${linkedName}`);
    expect(linked).toHaveTextContent('Work agent');
    expect(linked).toHaveTextContent('linked');
    expect(linked).not.toHaveTextContent('#-7');

    const local = screen.getByTestId('conversation-42');
    expect(local).toHaveAttribute('href', '/conv/42');
    expect(local).toHaveTextContent('#42');
  });
});

describe('FeatureItem and the conversation that builds the issue (PAN-7562)', () => {
  beforeEach(() => {
    localStorage.clear();
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-821': { issueId: 'PAN-821', state: 'working' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  });
  const builder = (over: Partial<Conversation> = {}): Partial<Conversation> => ({
    id: 41, name: '20261224-41cb', title: 'Fix login', status: 'active', sessionAlive: true, isWorking: true, issueId: 'PAN-9',
    workedIssues: [{ issueId: 'PAN-821', at: '2026-12-27T08:00:00.000Z', by: 'commits' }], ...over,
  });
  const words = () => screen.getByTestId('feature-meta-words').textContent;
  const dot = () => screen.getByTestId('issue-row-dot').dataset.dot;

  it.each([
    ['works on it', {}, 'Building: Fix login', 'working', 'building'],
    ['is idle', { isWorking: false }, 'Waiting: Fix login', 'rest', 'waiting'],
  ] as const)('names it when it %s, and links to it once in the expanded row', (_name, over, text, dotState, badge) => {
    renderFeature(<FeatureItem feature={makeFeature([])} isSelected={false} onSelect={() => {}} />, [builder(over)]);
    expect(words()).toBe(text);
    expect(dot()).toBe(dotState);
    expect(screen.getByTestId('feature-state')).toHaveAttribute('data-state', badge);
    const links = screen.getAllByRole('link', { name: /Fix login/ });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', '/conv/41');
  });

  it('cuts a long title in the badge, which must fit the column, and has it in full on hover', () => {
    const title = 'Say which conversation builds an issue';
    renderFeature(<FeatureItem feature={makeFeature([])} isSelected={false} onSelect={() => {}} />, [builder({ title })]);
    expect(screen.getByTestId('feature-state').textContent).toBe('Building: Say which conversation buil…');
    expect(screen.getByTestId('feature-state')).toHaveAttribute('title', `${title} is building it.`);
    expect(words()).toBe(`Building: ${title}`);
  });

  it('does not list it twice when it is linked to the issue as well', () => {
    const linked = { id: 41, name: '20261224-41cb', title: 'Fix login', status: 'active' };
    renderFeature(<FeatureItem feature={makeFeature([linked])} isSelected={false} onSelect={() => {}} />, [builder()]);
    expect(screen.getAllByRole('link', { name: /Fix login/ })).toHaveLength(1);
  });

  it('says since when nobody works on it, but not before the agents are read', () => {
    const feature = { ...makeFeature([]), taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: '2020-03-05T12:00:00Z' } } as ProjectFeature;
    const first = renderFeature(<FeatureItem feature={feature} isSelected={false} onSelect={() => {}} agentsPending />);
    expect(words()).toBe('Building · 2 of 4 items');
    first.unmount();
    renderFeature(<FeatureItem feature={feature} isSelected={false} onSelect={() => {}} />);
    expect(words()).toBe('Stalled: no agent since Mar 5, 2020 · 2 of 4 items');
    expect(screen.getByTestId('feature-state')).toHaveTextContent('Stalled: no agent since Mar 5, 2020');
  });

  it('keeps the words of an agent of its own, and of a merged issue', () => {
    const work = { type: 'work', sessionId: 's1', model: 'claude-sonnet-5', startedAt: '2026-12-27T08:00:00Z', presence: 'active', status: 'running', duration: 1 };
    const own = renderFeature(<FeatureItem feature={{ ...makeFeature([]), sessions: [work] } as unknown as ProjectFeature} isSelected={false} onSelect={() => {}} />, [builder()]);
    expect(words()).toBe('Building · sonnet-5');
    expect(screen.getByTestId('feature-state')).toHaveTextContent('Working');
    own.unmount();
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-821': { issueId: 'PAN-821', state: 'merged' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const aheadForGood = makeFeature([]);
    aheadForGood.resourceDetails = { ...aheadForGood.resourceDetails!, branchAheadOfMain: true } as ProjectFeature['resourceDetails'];
    renderFeature(<FeatureItem feature={aheadForGood} isSelected={false} onSelect={() => {}} />, [builder()]);
    expect(words()).toMatch(/^Merged/);
    expect(dot()).toBe('done');
  });
});
