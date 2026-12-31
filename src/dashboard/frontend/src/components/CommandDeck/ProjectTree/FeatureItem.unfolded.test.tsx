/** PAN-8031: the unfolded row has its agents and conversations, with the real agent rows and their menus. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SessionNode } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { useDashboardStore } from '../../../lib/store';
import { DialogProvider } from '../../DialogProvider';
import { FeatureItem } from './FeatureItem';
import type { ProjectFeature } from './ProjectNode';

vi.mock('../../shared/ModelPicker/ModelPicker', () => ({
  useAvailableModels: () => ({ groups: [{ provider: 'anthropic', label: 'Anthropic', models: [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }] }] }),
}));

const makeFeature = (over: Partial<ProjectFeature> = {}) => ({
  issueId: 'PAN-821', title: 'Test', projectName: 'test', branch: 'feature/pan-821', status: 'has_state', stateLabel: 'In Review',
  agentStatus: null, hasPlanning: true, hasPrd: true, hasState: true, isShadow: false, isRally: false, sessions: [], resourceSources: ['workspace', 'docker'],
  resourceDetails: {
    hasWorkspace: true, workspacePaths: ['/w/pan-821'], localBranchCount: 1, localBranchNames: ['feature/pan-821'], remoteBranchCount: 1, remoteBranchNames: ['feature/pan-821'],
    tmuxSessionCount: 1, tmuxSessionNames: ['agent-pan-821'], prs: [{ number: 42, title: 'Fix', state: 'OPEN', isDraft: false }], hasXbrief: true, hasTasks: true, hasPrd: true,
    dockerContainerCount: 2, dockerContainerNames: ['feature-pan-821-api-1', 'feature-pan-821-db-1'], conversations: [],
  },
  ...over,
}) as unknown as ProjectFeature;

const makeSession = (over: Partial<SessionNode> = {}): SessionNode => ({
  type: 'work', sessionId: 'agent-pan-821', model: 'claude-sonnet-4-6', startedAt: '2026-12-01T00:00:00.000Z', duration: 120, status: 'running', presence: 'active', ...over,
}) as SessionNode;

function renderRow(props: Partial<ComponentProps<typeof FeatureItem>> = {}, conversations: unknown[] | null = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (conversations) client.setQueryData(['conversations'], conversations);
  return render(
    <QueryClientProvider client={client}><DialogProvider>
      <FeatureItem feature={makeFeature()} title="The title" isSelected={false} onSelect={() => {}} onOpenFullPage={() => {}} {...props} />
    </DialogProvider></QueryClientProvider>,
  );
}

const row = () => document.querySelector<HTMLElement>('[data-component="feature-item"]')!;
const EMPTY = 'No agents or conversations yet.';
const READING = 'Reading agents and conversations';

describe('the unfolded issue row (PAN-8031)', () => {
  beforeEach(() => {
    localStorage.setItem('mc-feature-expanded:PAN-821', 'true');
    useDashboardStore.setState({
      issuesRaw: [], agentRuntimeById: {},
      derivedIssueStateByIssueId: {
        'PAN-821': { issueId: 'PAN-821', state: 'ready', pr: { url: 'https://github.com/eltmon/overdeck/pull/42', number: 42, reviewState: 'approved', checks: 'green', mergeable: true } },
      },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input) === '/api/conversations' ? new Promise<Response>(() => {}) : Response.json({})));
  });
  afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

  it('of an issue that waits for the merge, with a test stack, has only the arrow, "Full page", the title and its agents', () => {
    renderRow({ feature: makeFeature({ sessions: [makeSession()] }) });
    const agent = row().querySelector<HTMLElement>('[data-section="SessionNode"]')!;
    const own = within(row()).getAllByRole('button').filter((button) => !agent.contains(button));
    expect(own).toHaveLength(2);
    expect(own[0]).toHaveAccessibleName('Collapse sessions');
    expect(own[1]).toHaveAccessibleName('Full page');
    const links = within(row()).getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveTextContent('The title');
    expect(row()).not.toHaveTextContent(/#42|UAT|Containers|Merge$/);
    expect(screen.getByTestId('issue-state-words')).toHaveTextContent('Approved, waits for the merge');
  });

  it.each([
    ['a working agent', { status: 'running', presence: 'active' }, ['Pause', 'Stop']],
    ['a suspended agent', { status: 'running', presence: 'suspended' }, ['Resume', 'Stop']],
    ['a stopped agent', { status: 'stopped', presence: 'ended' }, ['Resume session']],
  ] as const)('the menu of %s keeps its actions, restart with another model and wipe', async (_name, state, items) => {
    const nothing = () => {};
    renderRow({
      feature: makeFeature({ sessions: [makeSession(state)] }),
      onPauseSession: nothing, onResumeSession: nothing, onStopSession: nothing, onRestartSession: nothing, onDeepWipe: nothing, onViewTerminal: nothing,
    });
    fireEvent.contextMenu(row().querySelector('[data-section="SessionNode"] button')!);
    const menu = await screen.findByRole('menu');
    for (const name of [...items, 'Deep Wipe']) expect(within(menu).getByRole('menuitem', { name }), name).toBeInTheDocument();
    const restart = within(menu).getAllByRole('menuitem').find((item) => item.getAttribute('aria-haspopup') === 'menu')!;
    fireEvent.click(restart);
    expect(await screen.findByRole('menuitem', { name: 'Opus 5.5' })).toBeInTheDocument();
  });

  it('opens the menu of the issue on a right-click of the row', () => {
    renderRow();
    fireEvent.contextMenu(screen.getByText('The title').closest('a')!);
    expect(within(screen.getByRole('menu')).getByText('Issue actions')).toBeInTheDocument();
  });

  it('says that an issue has no agents or conversations yet, beside "Full page"', () => {
    renderRow();
    expect(screen.getByText(EMPTY)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Full page' })).toBeInTheDocument();
  });

  it('does not say so while a list still loads, or when the filter hides the agent', () => {
    renderRow({ agentsPending: true });
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.getByText(READING)).toBeInTheDocument();
    cleanup();
    renderRow({}, null);
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.getByText(READING)).toBeInTheDocument();
    cleanup();
    renderRow({ feature: makeFeature({ sessions: [makeSession()] }), filter: 'failed' });
    expect(row().querySelector('[data-section="SessionNode"]')).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it('counts the stories of a Rally feature in its words', () => {
    renderRow({ feature: makeFeature({ isRally: true, childCount: 5, completedCount: 2 }) });
    expect(screen.getByTestId('issue-state-extra')).toHaveTextContent('2 of 5 stories');
  });
});
