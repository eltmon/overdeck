/** PAN-8036: the row of an issue that is ready to merge. It took over the cases of the page Awaiting Merge. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';
import type { UatContext } from '../../awaitingMergeApi';
import { ReadyRow, type ReadyRowProps } from './ReadyRow';

const confirm = vi.hoisted(() => vi.fn(async (_question: { title: string }) => true));
vi.mock('../../DialogProvider', () => ({ useConfirm: () => confirm }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() } }));

const CRITERION = { id: 'uat.ac1', title: 'Verify the UAT checklist is visible', status: 'pending', itemId: 'frontend', itemTitle: 'Frontend checklist' };
let client: QueryClient;
let server: ReturnType<typeof installStrictFetchMock>;
let uatContext: UatContext;
let rebuildAnswer: () => Response;
const sent = (method: string) => server.fetchMock.mock.calls
  .filter(([url, init]) => (init?.method ?? 'GET') === method && !String(url).endsWith('/api/dashboard/session'))
  .map(([url, init]) => [String(url), init?.body ? JSON.parse(String(init.body)) : undefined]);
const contextReads = () => sent('GET').filter(([url]) => url === '/api/workspaces/PAN-1686/uat-context');

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  uatContext = { acceptanceCriteria: [CRITERION] };
  rebuildAnswer = () => Response.json({ success: true });
  server = installStrictFetchMock(({ method, url }) => {
    if (url.endsWith('/api/dashboard/session')) return Response.json({ csrfToken: 'test' });
    if (method === 'GET' && url === '/api/merge-train/auto-merge') return Response.json({ issues: [{ issueId: 'PAN-1686', autoMerge: true }] });
    if (method === 'GET' && url === '/api/workspaces/PAN-1686/uat-context') return Response.json(uatContext);
    if (method === 'POST' && url === '/api/issues/PAN-1686/merge') return Response.json({ success: true });
    if (method === 'POST' && url === '/api/workspaces/PAN-1686/rebuild-stack') return rebuildAnswer();
    if (method === 'POST' && url === '/api/merge-train/policy/PAN-1686') return Response.json({ effectivePolicy: 'hold' });
    return undefined;
  });
});
afterEach(async () => {
  cleanup();
  await client.cancelQueries();
  client.clear();
  await server.assertNoUnexpectedRequests();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function show(over: Partial<ReadyRowProps> = {}) {
  const onMerged = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <ul><ReadyRow issueId="PAN-1686" title="Show UAT context" onMerged={onMerged} {...over} /></ul>
    </QueryClientProvider>,
  );
  return onMerged;
}
const unfold = () => fireEvent.click(screen.getByTestId('merge-uat-toggle-PAN-1686'));

describe('ReadyRow', () => {
  it('a press on Merge and Cancel send nothing, the confirmation sends one request (PAN-8025)', async () => {
    const onMerged = show();
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByTestId('merge-btn-PAN-1686'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Merge PAN-1686 to main?' }));
    await Promise.resolve();
    expect(sent('POST')).toEqual([]);
    fireEvent.click(screen.getByTestId('merge-btn-PAN-1686'));
    await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1));
    expect(sent('POST')).toEqual([['/api/issues/PAN-1686/merge', {}]]);
  });

  it('opens the drawer from the number and the title, and the tracker from a button of its own (PAN-8027)', () => {
    const unregister = registerDrawerHost();
    show({ trackerUrl: 'https://tracker.test/PAN-1686' });
    for (const name of ['PAN-1686', 'Show UAT context']) {
      fireEvent.click(screen.getByRole('link', { name }));
      expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1686');
      act(() => useDashboardStore.getState().closeIssue());
    }
    const tracker = screen.getByRole('link', { name: 'Open PAN-1686 on its tracker' });
    expect(tracker).toHaveAttribute('href', 'https://tracker.test/PAN-1686');
    expect(tracker).toHaveAttribute('target', '_blank');
    unregister();
  });

  it('links the pull request and the running app', () => {
    show({ prUrl: 'https://github.com/a/b/pull/12', workspace: { frontendUrl: 'https://feature-pan-1686.test', stackHealth: { healthy: true, reasons: [], lastObserved: '' } } });
    expect(screen.getByTestId('merge-pr-link-PAN-1686')).toHaveAttribute('href', 'https://github.com/a/b/pull/12');
    expect(screen.getByRole('link', { name: 'UAT' })).toHaveAttribute('href', 'https://feature-pan-1686.test');
  });

  it('has no app to open while the workspace is not known', () => {
    show();
    expect(screen.getByRole('button', { name: 'UAT' })).toBeDisabled();
    expect(screen.queryByTestId('merge-pr-link-PAN-1686')).toBeNull();
  });

  it('writes Hold as the merge rule', async () => {
    show();
    await waitFor(() => expect(screen.getByRole('button', { name: /Auto/ })).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.click(screen.getByRole('button', { name: /Hold/ }));
    await waitFor(() => expect(sent('POST')).toEqual([['/api/merge-train/policy/PAN-1686', { policy: 'hold' }]]));
  });
});

describe('ReadyRow with a stack that is down', () => {
  const DOWN = {
    frontendUrl: 'https://feature-pan-1686.test',
    apiUrl: 'https://api-feature-pan-1686.test',
    stackHealth: { healthy: false, reasons: ['api unhealthy: connection refused'], lastObserved: '2026-06-14T19:02:00.000Z' },
    containers: {
      postgres: { running: true, uptime: '2m', status: 'running', health: 'healthy', ports: [5432] },
      api: { running: true, uptime: '42s', status: 'running', health: 'starting', ports: [8080], lastFailureReason: 'connection refused' },
    },
  } as unknown as ReadyRowProps['workspace'];

  it('shows its state, and rebuilds it in place of the link', async () => {
    show({ workspace: DOWN });
    expect(screen.getByTestId('merge-uat-stack-PAN-1686')).toBeInTheDocument();
    for (const text of ['UAT stack 1/2 healthy', 'api unhealthy: connection refused', 'postgres', 'api', 'starting']) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expect(screen.queryByRole('link', { name: 'UAT' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild to UAT' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Rebuilding stack for PAN-1686', expect.anything()));
    expect(sent('POST')).toEqual([['/api/workspaces/PAN-1686/rebuild-stack', undefined]]);
  });

  it('says why a rebuild did not work, at once and afterwards', async () => {
    rebuildAnswer = () => Response.json({ error: 'no space left' }, { status: 500 });
    show({ workspace: { ...DOWN, pendingOperation: { type: 'rebuild-stack', status: 'failed', error: 'compose stopped' } } as unknown as ReadyRowProps['workspace'] });
    expect(screen.getByText('Rebuild failed: compose stopped')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild to UAT' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Stack rebuild failed for PAN-1686', { description: 'no space left' }));
  });
});

describe('ReadyRow, What to test', () => {
  it('reads when it opens, once, and folds again', async () => {
    show();
    expect(contextReads()).toHaveLength(0);
    unfold();
    expect(await screen.findByText('Verify the UAT checklist is visible')).toBeInTheDocument();
    expect(screen.getByText('What to test (UAT)')).toBeInTheDocument();
    expect(screen.getByText('(Frontend checklist)')).toBeInTheDocument();
    unfold();
    expect(screen.queryByTestId('merge-uat-context-PAN-1686')).toBeNull();
    unfold();
    expect(screen.getByText('Verify the UAT checklist is visible')).toBeInTheDocument();
    expect(contextReads()).toHaveLength(1);
  });

  it('falls back to the description when there are no acceptance criteria', async () => {
    uatContext = { acceptanceCriteria: [] };
    show({ description: 'Use the issue description as the manual UAT checklist.' });
    unfold();
    expect(await screen.findByText('Use the issue description as the manual UAT checklist.')).toBeInTheDocument();
    expect(screen.getByText('No deliverables available.')).toBeInTheDocument();
    expect(screen.getByText('No file changes available.')).toBeInTheDocument();
  });

  it('shows the deliverables, the changed files and how many more there are', async () => {
    uatContext = {
      acceptanceCriteria: [CRITERION],
      deliverables: [{ id: 'changes', title: 'Expected changes section', status: 'completed', action: 'Render deliverables and PR changed files.' }],
      changedFiles: [{ path: 'src/components/work/merge/ReadyRow.tsx', status: 'M', additions: 42, deletions: 3 }],
      changedFilesOmitted: 2,
    };
    show();
    unfold();
    expect(await screen.findByText('Expected changes section')).toBeInTheDocument();
    for (const text of ['Expected changes', 'Render deliverables and PR changed files.', 'src/components/work/merge/ReadyRow.tsx', 'M', '+42', '-3', '+2 more files']) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
  });
});
