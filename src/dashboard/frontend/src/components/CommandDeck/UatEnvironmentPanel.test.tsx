/** PAN-8031: the part "Test stack" of the Overview: the app, the stack, and every stack action in every state. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast: mocks }));
vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }),
}));

import { useDashboardStore } from '../../lib/store';
import { pickupStateAnswer } from '../../test-utils/pickupStateAnswer';
import type { Issue } from '../../types';
import { DialogProvider } from '../DialogProvider';
import { UatEnvironmentPanel } from './UatEnvironmentPanel';
import type { WorkspaceContainerStatus, WorkspaceData, WorkspaceStackHealth } from './ZoneCOverviewTabs/queries';

const APP = 'https://feature-pan-1.overdeck.localhost';
const API = 'https://api-feature-pan-1.overdeck.localhost';

const container = (over: Partial<WorkspaceContainerStatus>): WorkspaceContainerStatus => ({ running: true, uptime: '2m', health: 'healthy', ...over });
const health = (over: Partial<WorkspaceStackHealth>): WorkspaceStackHealth => ({ healthy: true, reasons: [], lastObserved: '2026-12-30T00:00:00Z', ...over });
const exited = container({ running: false, uptime: null, status: 'exited', health: 'unknown' });

const STACKS = {
  healthy: { containers: { api: container({}) }, stackHealth: health({}) },
  starting: { containers: { api: container({ health: 'starting' }) }, stackHealth: health({ healthy: false }) },
  unhealthy: { containers: { api: container({ health: 'unhealthy' }) }, stackHealth: health({ healthy: false, reasons: ['api unhealthy: connection refused'] }) },
  stopped: { containers: { api: exited }, stackHealth: health({ healthy: false }) },
  missing: { containers: {}, stackHealth: health({ stackExpected: false }) },
  orphaned: { containers: {}, stackHealth: health({ healthy: false, reasons: ['no containers'] }) },
} satisfies Record<string, Partial<WorkspaceData>>;

const REMOVE = ['reap'];
const FILES = ['open-state-dir', 'copy-stack-name'];
const ACTIONS: Record<keyof typeof STACKS, string[]> = {
  healthy: ['logs', 'restart', 'rebuild', 'stop', ...FILES, ...REMOVE],
  starting: ['logs', 'restart', 'rebuild', 'stop', ...FILES, ...REMOVE],
  unhealthy: ['logs', 'rebuild', 'restart', 'stop', ...FILES, ...REMOVE],
  stopped: ['start', 'logs', 'rebuild', ...FILES, ...REMOVE],
  missing: ['rebuild', ...FILES, ...REMOVE],
  orphaned: ['logs', 'rebuild', 'restart', 'stop', ...FILES, ...REMOVE],
};

/** What a press sends; the copy of the stack name sends nothing. */
const REQUEST: Record<string, string | null> = {
  logs: 'GET /api/workspaces/PAN-1/stack-logs',
  restart: 'POST /api/workspaces/PAN-1/stack/restart',
  rebuild: 'POST /api/workspaces/PAN-1/rebuild-stack',
  stop: 'POST /api/workspaces/PAN-1/stack/stop',
  start: 'POST /api/workspaces/PAN-1/stack/start',
  'open-state-dir': 'GET /api/workspaces/PAN-1/state-dir',
  'copy-stack-name': null,
  reap: 'POST /api/workspaces/PAN-1/reap',
};

let workspace: WorkspaceData;
/** Every request that a press sends; the reads of the workspace and of the issue's action list are left out. */
let sent: string[];
const workspaceReads = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === '/api/workspaces/PAN-1').length;
const ACTION_LIST_READS = ['/api/orders', '/api/deft/issues'];
let answer: (url: string) => Promise<Response>;
const openTab = vi.fn();
const confirmQuestion = vi.fn(() => true);

function renderPanel(over: Partial<WorkspaceData>) {
  workspace = { exists: true, issueId: 'PAN-1', path: '/tmp/pan-1', frontendUrl: APP, apiUrl: API, ...over };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider>
        <UatEnvironmentPanel issueId="PAN-1" />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

const actionIds = () => screen.queryAllByTestId(/^uat-panel-action-/).map((button) => button.getAttribute('data-testid')?.replace('uat-panel-action-', ''));
const settle = () => waitFor(() => expect(screen.getByTestId('drawer-details-test-stack')).toHaveAttribute('aria-busy', 'false'));

beforeEach(() => {
  sent = [];
  answer = async () => Response.json({ success: true, logs: 'x', path: '/state', started: ['web'] });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/workspaces/PAN-1') return Response.json(workspace);
    if (url.startsWith('/api/backlog/issue-state')) return pickupStateAnswer();
    if (ACTION_LIST_READS.includes(url)) return Response.json({});
    sent.push(`${init?.method ?? 'GET'} ${url}`);
    return answer(url);
  }));
  vi.stubGlobal('open', openTab);
  vi.stubGlobal('confirm', confirmQuestion);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  vi.clearAllMocks();
  confirmQuestion.mockReturnValue(true);
  useDashboardStore.setState({ issuesRaw: [], agentsById: {}, derivedIssueStateByIssueId: {} });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('UatEnvironmentPanel', () => {
  it.each(Object.keys(STACKS) as Array<keyof typeof STACKS>)('shows every action of a stack that is %s, and each sends its one request', async (state) => {
    renderPanel(STACKS[state]);
    expect(await screen.findByRole('heading', { level: 3, name: 'Test stack' })).toBeInTheDocument();
    expect(actionIds()).toEqual(ACTIONS[state]);
    expect(screen.getByTestId('uat-stack-status')).toBeInTheDocument();

    for (const id of ACTIONS[state]) {
      sent = [];
      fireEvent.click(screen.getByTestId(`uat-panel-action-${id}`));
      await settle();
      expect(sent, id).toEqual(REQUEST[id] === null ? [] : [REQUEST[id]]);
    }
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('shows the app and the API as links while the stack is up, each once', async () => {
    renderPanel(STACKS.healthy);
    const panel = await screen.findByTestId('drawer-details-test-stack');
    expect(panel).toHaveAttribute('data-section', 'UatEnvironmentPanel');
    expect(within(panel).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([APP, API]);
    expect(screen.queryByTestId('uat-panel-start-app')).toBeNull();
  });

  it('shows the address of a stack that was never built without a link', async () => {
    renderPanel(STACKS.missing);
    const panel = await screen.findByTestId('drawer-details-test-stack');
    expect(panel).toHaveTextContent('feature-pan-1.overdeck.localhost');
    expect(within(panel).queryAllByRole('link')).toEqual([]);
  });

  const DOCS = 'https://docs-feature-pan-1.overdeck.localhost';
  const SERVICES = [{ name: 'Frontend', url: `${APP}/` }, { name: 'API', url: API }, { name: 'docs', url: DOCS }, { name: 'worker' }];
  const links = () => within(screen.getByTestId('drawer-details-test-stack')).queryAllByRole('link');

  it('links every other service by its name, and no address twice', async () => {
    renderPanel({ ...STACKS.healthy, services: SERVICES });
    expect(await screen.findByRole('link', { name: 'docs' })).toHaveAttribute('href', DOCS);
    expect(links().map((link) => link.getAttribute('href'))).toEqual([APP, API, DOCS]);
  });

  it.each(['stopped', 'missing'] as const)('links no other service of a stack that is %s', async (state) => {
    renderPanel({ ...STACKS[state], services: SERVICES });
    await screen.findByTestId('drawer-details-test-stack');
    expect(links()).toEqual([]);
  });

  /** An issue for which the action list offers "Rebuild & start": planned, with a workspace and no agent at work. */
  const plannedIssue = () => useDashboardStore.setState({
    issuesRaw: [{ id: 'PAN-1', identifier: 'PAN-1', title: 'x', status: 'Todo', state: 'todo', labels: [], hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1' } as unknown as Issue],
  });

  it.each([
    ['a healthy stack', STACKS.healthy],
    ['a workspace without a known stack', {}],
  ])('has "Rebuild & start" for %s, and a press sends one request', async (_name, stack) => {
    plannedIssue();
    renderPanel(stack);
    fireEvent.click(await screen.findByRole('button', { name: 'Rebuild & start' }));
    await waitFor(() => expect(sent).toContain('POST /api/workspaces/PAN-1/rebuild-and-start'));
    expect(sent.filter((request) => request.startsWith('POST'))).toEqual(['POST /api/workspaces/PAN-1/rebuild-and-start']);
  });

  it('keeps "Remove workspace" after "Rebuild & start"', async () => {
    plannedIssue();
    renderPanel(STACKS.healthy);
    await screen.findByRole('button', { name: 'Rebuild & start' });
    const names = screen.getAllByRole('button').map((button) => button.textContent);
    expect(names.slice(-2)).toEqual(['Rebuild & start', 'Remove workspace']);
  });

  it('says why a stack is broken', async () => {
    renderPanel(STACKS.unhealthy);
    expect(await screen.findByText('api unhealthy: connection refused')).toBeInTheDocument();
  });

  it('is not there without a workspace, or for a workspace that has no app and no stack', async () => {
    renderPanel({ exists: false });
    await waitFor(() => expect(workspaceReads()).toBe(1));
    await act(async () => {});
    expect(screen.queryByTestId('drawer-details-test-stack')).toBeNull();
    cleanup();
    renderPanel({ frontendUrl: undefined, apiUrl: undefined });
    await waitFor(() => expect(workspaceReads()).toBe(2));
    await act(async () => {});
    expect(screen.queryByTestId('drawer-details-test-stack')).toBeNull();
  });

  it.each([
    ['stopped', STACKS.stopped],
    ['reclaimed', { ...STACKS.healthy, stackHealth: health({ reclaimed: ['web-1'] }) }],
  ])('"Start and open the app" of a %s stack opens the tab before it wakes the app', async (_state, stack) => {
    let release: (response: Response) => void = () => {};
    answer = () => new Promise((resolve) => { release = resolve; });
    renderPanel(stack);
    const start = await screen.findByRole('button', { name: 'Start and open the app' });
    expect(screen.queryAllByRole('link')).toEqual([]);

    fireEvent.click(start);
    expect(openTab).toHaveBeenCalledExactlyOnceWith(APP, '_blank', 'noopener,noreferrer');
    expect(sent).toEqual([]);
    await waitFor(() => expect(sent).toEqual(['POST /api/workspaces/PAN-1/wake']));
    expect(start).toHaveTextContent('Starting the app…');
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();

    await act(async () => release(Response.json({ started: ['web-1'] })));
    expect(mocks.success).toHaveBeenCalledWith('Started web-1');
    await settle();
    expect(start).toBeEnabled();
  });

  it('says why the app did not start', async () => {
    answer = async () => Response.json({ error: 'boom' }, { status: 500 });
    renderPanel(STACKS.stopped);
    fireEvent.click(await screen.findByRole('button', { name: 'Start and open the app' }));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('boom'));
    expect(mocks.success).not.toHaveBeenCalled();
  });

  it('shows the pending state and disables every button while the server works on the stack', async () => {
    renderPanel({ ...STACKS.stopped, pendingOperation: { type: 'start-stack', status: 'running', startedAt: '2026-12-30T00:00:00Z' } });
    const panel = await screen.findByTestId('drawer-details-test-stack');
    expect(panel).toHaveAttribute('aria-busy', 'true');
    expect(panel.querySelector('.animate-spin')).not.toBeNull();
    expect(actionIds()).toEqual(ACTIONS.starting);
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
  });

  it('disables every button until a press has returned, so a second press sends nothing', async () => {
    let release: (response: Response) => void = () => {};
    answer = () => new Promise((resolve) => { release = resolve; });
    renderPanel(STACKS.stopped);
    const start = await screen.findByTestId('uat-panel-action-start');
    fireEvent.click(start);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(start.querySelector('.animate-spin')).not.toBeNull();
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
    fireEvent.click(start);
    expect(sent).toEqual(['POST /api/workspaces/PAN-1/stack/start']);

    // The server now works on it, and the part says so without a reload.
    workspace = { ...workspace, pendingOperation: { type: 'start-stack', status: 'running', startedAt: '2026-12-30T00:00:00Z' } };
    await act(async () => release(Response.json({ success: true })));
    await waitFor(() => expect(actionIds()).toEqual(ACTIONS.starting));
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
  });

  it('removes the workspace only after a yes, through the reap route and never through deep-wipe', async () => {
    confirmQuestion.mockReturnValue(false);
    renderPanel(STACKS.stopped);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove workspace' }));
    await settle();
    expect(confirmQuestion).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);

    confirmQuestion.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Remove workspace' }));
    await settle();
    expect(sent).toEqual(['POST /api/workspaces/PAN-1/reap']);
  });
});
