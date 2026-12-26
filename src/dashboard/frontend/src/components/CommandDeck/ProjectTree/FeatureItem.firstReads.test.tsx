/** PAN-7369: what a sidebar row asks the server for when the page opens, and what only on use. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDashboardStore, seedDashboardStore } from '../../../test-utils/renderCounter';
import { DialogProvider } from '../../DialogProvider';
import { FeatureItem } from './FeatureItem';
import type { ProjectFeature } from './ProjectNode';

vi.mock('../../shared/ModelPicker/ModelPicker', () => ({ useAvailableModels: () => ({ groups: [] }) }));

const DETAILS = { dockerContainerNames: ['feature-pan-1-api-1'] };
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.endsWith('/resource-details')) return Response.json(DETAILS);
  if (url.endsWith('/has-session')) return Response.json({ lifecycle: { canResumeSession: false } });
  return Response.json(url === '/api/orders' ? [] : {});
});
const asked = (part: string) => fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => url.includes(part));

const feature = (issueId: string, dockerContainerCount = 0) => ({
  issueId, title: `Title of ${issueId}`, projectName: 'test', branch: `feature/${issueId.toLowerCase()}`, status: 'has_state', stateLabel: 'In Progress',
  agentStatus: null, hasPlanning: true, hasPrd: true, hasState: true, isShadow: false, isRally: false, sessions: [], resourceSources: ['workspace'],
  resourceDetails: {
    hasWorkspace: false, workspacePaths: [], localBranchCount: 0, localBranchNames: [], remoteBranchCount: 0, remoteBranchNames: [],
    tmuxSessionCount: 0, tmuxSessionNames: [], prs: [], hasXbrief: false, hasTasks: false, hasPrd: false,
    dockerContainerCount, dockerContainerNames: [], conversations: [],
  },
}) as unknown as ProjectFeature;

function renderRows(features: ProjectFeature[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (rows: ProjectFeature[]) => (
    <QueryClientProvider client={client}><DialogProvider>
      {rows.map((row) => <FeatureItem key={row.issueId} feature={row} title={row.title} isSelected={false} onSelect={() => {}} />)}
    </DialogProvider></QueryClientProvider>
  );
  const view = render(tree(features));
  return (rows: ProjectFeature[]) => view.rerender(tree(rows));
}

const seedClosed = (issueId: string) => localStorage.setItem(`mc-feature-expanded:${issueId}`, 'false');

/** Lets every read of the first render leave. */
const settle = () => waitFor(() => expect(asked('/api/merge-train/')).not.toHaveLength(0));

describe('FeatureItem first reads (PAN-7369)', () => {
  const ISSUES = ['PAN-1', 'PAN-2', 'PAN-3'];

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockClear();
    localStorage.clear();
    seedDashboardStore({
      agentsById: Object.fromEntries(ISSUES.map((issueId) => {
        const id = `agent-${issueId.toLowerCase()}`;
        return [id, { id, issueId, status: 'stopped' }];
      })),
    } as never);
  });
  afterEach(() => {
    cleanup();
    resetDashboardStore();
    vi.unstubAllGlobals();
  });

  it('asks about no stopped agent until a menu opens, and then about that one', async () => {
    // Closed rows: an open one asks once for its Resume chip.
    for (const issueId of ISSUES) seedClosed(issueId);
    renderRows(ISSUES.map((issueId) => feature(issueId)));
    await settle();
    expect(asked('/has-session')).toEqual([]);

    fireEvent.contextMenu(screen.getByText('Title of PAN-2').closest('button')!);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await waitFor(() => expect(asked('/has-session')).toEqual(['/api/agents/agent-pan-2/has-session']));
  });

  it('keeps a dialog that the menu opened after the menu has closed', async () => {
    renderRows([feature('PAN-1')]);
    fireEvent.contextMenu(screen.getByText('Title of PAN-1').closest('button')!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Danger' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Cancel issue' }));

    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('reads the container names only once there are containers, and then shows them', async () => {
    const show = renderRows([feature('PAN-1')]);
    await settle();
    expect(asked('/resource-details')).toEqual([]);

    show([feature('PAN-1', 1)]);
    await waitFor(() => expect(document.querySelector('[data-section="ResourcesGroup"]')).not.toBeNull());
    expect(asked('/resource-details')).toEqual(['/api/issues/PAN-1/resource-details']);
  });
});
