/** PAN-8031: an unfolded row shows its agents and conversations, so it asks for no containers, no workspace and no merge batch. */
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../../lib/queryClientOptions';
import { DialogProvider } from '../../DialogProvider';
import { FeatureItem } from './FeatureItem';
import type { ProjectFeature } from './ProjectNode';

vi.mock('../../shared/ModelPicker/ModelPicker', () => ({ useAvailableModels: () => ({ groups: [] }) }));

const fetchMock = vi.fn(async (_input: RequestInfo | URL) => Response.json({}));

const feature = {
  issueId: 'PAN-821', title: 'Test', projectName: 'test', branch: 'feature/pan-821', status: 'has_state', stateLabel: 'In Progress', state: 'ready',
  agentStatus: null, hasPlanning: true, hasPrd: true, hasState: true, isShadow: false, isRally: false, sessions: [], resourceSources: ['workspace', 'docker'],
  resourceDetails: {
    hasWorkspace: true, workspacePaths: [], localBranchCount: 0, localBranchNames: [], remoteBranchCount: 0, remoteBranchNames: [],
    tmuxSessionCount: 0, tmuxSessionNames: [], prs: [], hasXbrief: false, hasTasks: false, hasPrd: false,
    dockerContainerCount: 2, dockerContainerNames: ['feature-pan-821-api-1', 'feature-pan-821-db-1'], conversations: [],
  },
} as unknown as ProjectFeature;

describe('FeatureItem requests (PAN-8031)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('fetch', fetchMock); fetchMock.mockClear(); localStorage.setItem('mc-feature-expanded:PAN-821', 'true'); });
  afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('an unfolded row with containers sends no request for them in 60 s', async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS })}>
        <DialogProvider><FeatureItem feature={feature} isSelected={false} onSelect={() => {}} onOpenFullPage={() => {}} /></DialogProvider>
      </QueryClientProvider>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByRole('button', { name: 'Full page' })).toBeInTheDocument();
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.filter((url) => /\/api\/(workspaces\/|resources|merge-train\/)|resource-details/.test(url))).toEqual([]);
  });
});
