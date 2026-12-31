/** PAN-8036: the page of Work, Merge: its parts and their order, the filters of Work, and a force from a row. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../../lib/store';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';
import { DialogProvider } from '../../DialogProvider';
import { board, car, project } from '../../merge-train/train/__tests__/fixtures';
import { WorkMerge, type WorkMergeProps } from './WorkMerge';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

const pr = (number: number, over: object = {}) => ({ url: `https://github.com/a/b/pull/${number}`, number, reviewState: 'approved', checks: 'green', mergeable: true, ...over });
const ISSUES: Array<[id: string, title: string, state: string, pr?: object, tracker?: string]> = [
  ['MIN-1', 'Login by phone', 'ready', pr(1)],
  ['PAN-3', 'Faster board', 'ready', pr(3)],
  ['PAN-2', 'Fix the login', 'ready', pr(2)],
  ['PAN-4', 'Canceled login', 'ready', pr(4), 'canceled'],
  ['PAN-5', 'Login with red tests', 'in-review', pr(5, { checks: 'red', reviewState: 'changes-requested' })],
  ['MIN-6', 'A conflict', 'in-review', pr(6, { mergeable: false, reviewState: 'none' })],
  ['PAN-7', 'Still in review', 'in-review', pr(7, { checks: 'pending', mergeable: null, reviewState: 'none' })],
  ['PAN-8', 'Is merged', 'merged', pr(8, { merged: true })],
];

let client: QueryClient;
let server: ReturnType<typeof installStrictFetchMock>;
let config: Record<string, unknown>;
const requests = (method: string) => server.fetchMock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === method)
  .map(([url]) => String(url)).filter((url) => !url.endsWith('/api/dashboard/session'));

function setIssues(issues: typeof ISSUES) {
  useDashboardStore.setState({
    bootstrapComplete: true, agentsById: {}, backendPanesById: {},
    issuesRaw: issues.map(([id, title, , , state = 'in_progress']) => ({ id, identifier: id, title, status: '', state, priority: 2, labels: [], url: `https://tracker.test/${id}`, createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z' })),
    derivedIssueStateByIssueId: Object.fromEntries(issues.map(([id, , state, own]) => [id, { issueId: id, state, attention: [], ...(own ? { pr: own } : {}) }])),
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
}

beforeEach(() => {
  setIssues(ISSUES);
  config = { merge_train_enabled: true };
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  server = installStrictFetchMock(({ method, url, init }) => {
    if (url.endsWith('/api/dashboard/session')) return Response.json({ csrfToken: 'test' });
    if (url === '/api/merge-train/config') {
      if (method === 'POST') config = { ...config, ...JSON.parse(String(init?.body)) as object };
      return Response.json(config);
    }
    if (method === 'POST' && /^\/api\/issues\/PAN-5\/forge-(approve|merge)$/.test(url)) return Response.json({ success: true, results: [] });
    if (method !== 'GET') return undefined;
    if (url === '/api/registered-projects') return Response.json([{ key: 'overdeck', name: 'Overdeck', path: '/p/o', linearTeam: 'PAN' }, { key: 'myn', name: 'Mind Your Now', path: '/p/m', linearTeam: 'MIN' }]);
    if (url === '/api/merge-train/board') {
      return Response.json(board([
        project({ projectName: 'Overdeck', cars: [car({ issueId: 'PAN-2' })] }),
        project({ projectKey: 'myn', projectName: 'Mind Your Now', cars: [car({ issueId: 'MIN-1' })] }),
        project({ projectKey: 'idle', projectName: 'Idle' }),
      ]));
    }
    if (url === '/api/merge-train/merge-backend') return Response.json({ available: true, mode: 'gh-cli', detail: 'ok' });
    if (url === '/api/merge-train/auto-merge') return Response.json({ issues: [] });
    if (url.startsWith('/api/workspaces/')) return Response.json({ exists: true, frontendUrl: `https://${url.split('/').pop()!.toLowerCase()}.test` });
    if (url.startsWith('/api/session-trees?')) return Response.json({});
    if (url === '/api/conversations' || url.startsWith('/api/issues/resource-allocated')) return Response.json([]);
    return undefined;
  });
});
afterEach(async () => {
  cleanup();
  await client.cancelQueries();
  client.clear();
  await server.assertNoUnexpectedRequests();
  vi.unstubAllGlobals();
});

function show(over: Partial<WorkMergeProps> = {}) {
  render(
    <QueryClientProvider client={client}>
      <DialogProvider><WorkMerge project={null} query="" {...over} /></DialogProvider>
    </QueryClientProvider>,
  );
}
const PARTS = ['Ready to merge', 'Blocked', 'Merge policy', 'Not ready, merge anyway'];
const rows = (part: string) => {
  const region = screen.queryByRole('region', { name: part });
  return region ? [...region.querySelectorAll('li[data-issue-id]')].map((row) => row.getAttribute('data-issue-id')) : null;
};
const openForce = () => fireEvent.click(screen.getByRole('button', { name: /^Not ready, merge anyway/ }));

describe('WorkMerge', () => {
  it('has its parts in order, each with its issues', async () => {
    show();
    openForce();
    const headings = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
    expect(headings).toEqual(['Ready to merge3', 'Merge train', 'Blocked2', expect.stringMatching(/^Merge policy/), 'Not ready, merge anyway3']);
    expect(PARTS.map(rows)).toEqual([
      ['PAN-2', 'PAN-3', 'MIN-1'],
      ['MIN-6', 'PAN-5'],
      ['MIN-1', 'MIN-6', 'PAN-2', 'PAN-3', 'PAN-4', 'PAN-5', 'PAN-7'],
      ['MIN-6', 'PAN-5', 'PAN-7'],
    ]);
    expect(within(screen.getByTestId('merge-blocked-PAN-5')).getByText('Checks failed')).toBeInTheDocument();
    expect(within(screen.getByTestId('merge-blocked-MIN-6')).getByText('Conflicts with main')).toBeInTheDocument();
    expect(within(screen.getByTestId('merge-force-PAN-7')).getByText('Checks: running')).toBeInTheDocument();
  });

  it('starts with the forced merges folded', () => {
    show();
    expect(screen.getByRole('button', { name: /^Not ready, merge anyway/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('merge-force-PAN-5')).toBeNull();
  });

  it('reads the workspace of the shown ready issues only', async () => {
    show({ project: 'overdeck', query: 'login' });
    await waitFor(() => expect(within(screen.getByTestId('merge-row-PAN-2')).getByRole('link', { name: 'UAT' })).toHaveAttribute('href', 'https://pan-2.test'));
    expect(requests('GET').filter((url) => url.startsWith('/api/workspaces/'))).toEqual(['/api/workspaces/PAN-2']);
  });

  it.each<[string, Partial<WorkMergeProps>, Array<string[] | null>, string[]]>([
    ['the project', { project: 'myn' }, [['MIN-1'], ['MIN-6'], ['MIN-1', 'MIN-6'], ['MIN-6']], ['myn']],
    ['the search', { query: 'LOGIN' }, [['PAN-2', 'MIN-1'], ['PAN-5'], ['MIN-1', 'PAN-2', 'PAN-4', 'PAN-5'], ['PAN-5']], ['overdeck', 'myn']],
    ['both', { project: 'overdeck', query: 'login' }, [['PAN-2'], ['PAN-5'], ['PAN-2', 'PAN-4', 'PAN-5'], ['PAN-5']], ['overdeck']],
  ])('follows %s in every list, and the project in the train', async (_name, over, lists, trains) => {
    show(over);
    await waitFor(() => expect(rows('Ready to merge')).toEqual(lists[0]));
    openForce();
    expect(PARTS.map(rows)).toEqual(lists);
    await screen.findByTestId(`merge-train-project-${trains[0]}`);
    expect(['overdeck', 'myn'].filter((key) => screen.queryByTestId(`merge-train-project-${key}`))).toEqual(trains);
    expect(screen.queryByTestId('merge-train-project-filter')).toBeNull();
  });

  it('says that nothing matches the filter, without the parts that are empty', () => {
    show({ query: 'no such issue' });
    expect(screen.getByText('Nothing that is ready to merge matches the filter.')).toBeInTheDocument();
    expect(PARTS.map(rows)).toEqual([[], null, null, null]);
    expect(screen.getByRole('heading', { name: 'Merge train' })).toBeInTheDocument();
  });

  it('says when an issue stands here while nothing is ready', () => {
    setIssues([]);
    show();
    expect(screen.getByText('Nothing is ready to merge. An issue stands here when its review is approved and its tests are green.')).toBeInTheDocument();
  });

  it.each([
    ['Force approve…', 'Force approve PAN-5?', 'Force approve', '/api/issues/PAN-5/forge-approve'],
    ['Force merge…', 'Force merge PAN-5?', 'Force merge', '/api/issues/PAN-5/forge-merge'],
  ])('"%s" asks the question of the drawer, and Cancel sends nothing', async (action, title, yes, url) => {
    show({ query: 'pan-5' });
    openForce();
    const press = () => fireEvent.click(within(screen.getByTestId('merge-force-PAN-5')).getByRole('button', { name: action }));
    press();
    expect(await screen.findByRole('alertdialog', { name: title })).toHaveTextContent('#5 on GitHub');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(requests('POST')).toEqual([]);
    press();
    expect(await screen.findByRole('button', { name: yes })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Confirmation text'), { target: { value: yes } });
    fireEvent.click(screen.getByRole('button', { name: yes }));
    await waitFor(() => expect(requests('POST')).toEqual([url]));
  });
});

describe('WorkMerge, the merge train', () => {
  it('shows each project with something on its train, and names the idle ones', async () => {
    show();
    expect(await screen.findByTestId('merge-train-project-overdeck')).toBeInTheDocument();
    expect(screen.getByTestId('merge-train-idle-footer')).toHaveTextContent('1 project with nothing to merge: Idle');
    expect(screen.getByText(/Assembles and batch-tests ready features per project/)).toBeInTheDocument();
  });

  it('opens a project from its name (PAN-5679)', async () => {
    const onOpenProject = vi.fn();
    show({ onOpenProject });
    fireEvent.click(await screen.findByTestId('merge-train-project-name-overdeck'));
    expect(onOpenProject.mock.calls).toEqual([['Overdeck']]);
  });

  it('switches the train for all projects', async () => {
    show();
    const toggle = await screen.findByRole('switch', { name: 'Merge train' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    fireEvent.click(toggle);
    await waitFor(() => expect(config).toEqual({ merge_train_enabled: false }));
    await waitFor(() => expect(toggle).toHaveTextContent('Off'));
  });
});
