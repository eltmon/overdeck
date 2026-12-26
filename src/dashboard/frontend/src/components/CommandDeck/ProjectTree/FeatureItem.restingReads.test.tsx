/** PAN-7177: an open row without containers reads its workspace every 5 minutes, and every 30 s once a stack runs, unless the server announces its changes (PAN-7355). */
import { act, cleanup, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../../lib/queryClientOptions';
import { usePageStatusPush } from '../../../lib/pageStatusPush';
import { DialogProvider } from '../../DialogProvider';
import { FeatureItem } from './FeatureItem';
import type { ProjectFeature } from './ProjectNode';

vi.mock('../../shared/ModelPicker/ModelPicker', () => ({ useAvailableModels: () => ({ groups: [] }) }));

const WORKSPACE = '/api/workspaces/PAN-821';
let pendingOperation: unknown = null;
const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
  Response.json(String(input) === WORKSPACE ? { exists: true, issueId: 'PAN-821', hasDocker: true, containers: {}, pendingOperation } : {}));

const feature = (dockerContainerCount: number) => ({
  issueId: 'PAN-821', title: 'Test', projectName: 'test', branch: 'feature/pan-821', status: 'has_state', stateLabel: 'In Progress',
  agentStatus: null, hasPlanning: true, hasPrd: true, hasState: true, isShadow: false, isRally: false, sessions: [], resourceSources: ['workspace'],
  resourceDetails: {
    hasWorkspace: true, workspacePaths: [], localBranchCount: 0, localBranchNames: [], remoteBranchCount: 0, remoteBranchNames: [],
    tmuxSessionCount: 0, tmuxSessionNames: [], prs: [], hasXbrief: false, hasTasks: false, hasPrd: false,
    dockerContainerCount, dockerContainerNames: [], conversations: [],
  },
}) as unknown as ProjectFeature;

const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function readsIn(ms: number): Promise<number> {
  fetchMock.mockClear();
  await wait(ms);
  return fetchMock.mock.calls.filter(([url]) => String(url) === WORKSPACE).length;
}

describe('FeatureItem workspace reads (PAN-7177)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('fetch', fetchMock); localStorage.clear(); pendingOperation = null; });
  afterEach(() => { cleanup(); usePageStatusPush.setState({ pushed: new Set() }); vi.unstubAllGlobals(); vi.useRealTimers(); });

  function open(containers: number) {
    const client = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS });
    const row = (count: number) => (
      <QueryClientProvider client={client}><DialogProvider><FeatureItem feature={feature(count)} isSelected={false} onSelect={() => {}} /></DialogProvider></QueryClientProvider>
    );
    const view = render(row(containers));
    return (count: number) => view.rerender(row(count));
  }

  it('rests without containers, and wakes when the project list reports one', async () => {
    const show = open(0);
    await wait(100);
    expect(await readsIn(300_000)).toBe(1);
    show(2);
    expect(await readsIn(60_000)).toBe(2);
  });

  it('rests with containers while the server announces the health of their stack', async () => {
    usePageStatusPush.setState({ pushed: new Set(['workspaceStacks']) });
    open(2);
    await wait(100);
    expect(await readsIn(120_000)).toBe(0);
    act(() => usePageStatusPush.setState({ pushed: new Set() }));
    expect(await readsIn(60_000)).toBe(2);
  });

  it.each([[0, false], [2, true]])('keeps reading while a stack operation runs (containers: %i, pushed: %s)', async (containers, pushed) => {
    pendingOperation = { type: 'start', status: 'running' };
    usePageStatusPush.setState({ pushed: new Set(pushed ? ['workspaceStacks'] : []) });
    open(containers);
    await wait(100);
    expect(await readsIn(60_000)).toBe(2);
  });
});
