/**
 * PAN-6510 (WI-5) — the Work destination: one header with Board, List, Loop and Analytics tabs,
 * a shared project and search filter held in the URL, and the experimental Analytics switch.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Tab } from '../../components/Header';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { useDashboardStore } from '../../lib/store';
import { WORK_VIEW_BY_TAB, isWorkTab, setWorkFilter, useWorkRoute, workUrlForTab, type WorkTab } from '../../lib/work/workRoute';
import { fetchRegisteredProjects } from '../../lib/registeredProjects';
import { WorkView } from '../factory-work';
import { getTabFromPath, normalizeCurrentRoute } from '../routes';

let experimental = true;
let needsItems: NeedsYouItem[] = [];
let feedbackEnabled: { projects: Array<{ projectKey: string; name: string }>; loaded: boolean } = { projects: [], loaded: true };

function stub(testId: string, rowAttr: 'data-issue-id' | 'data-issue') {
  return function Stub() {
    const { project, query } = useWorkRoute();
    return (
      <div data-testid={testId} data-project={project ?? ''} data-query={query}>
        <div {...{ [rowAttr]: 'PAN-1' }}>PAN-1</div>
        <div {...{ [rowAttr]: 'PAN-2' }}>PAN-2</div>
      </div>
    );
  };
}

vi.mock('../../components/KanbanBoard', () => ({ KanbanBoard: stub('board-stub', 'data-issue-id') }));
vi.mock('../../components/Pipeline/PipelineView', () => ({ PipelineView: stub('list-stub', 'data-issue-id') }));
vi.mock('../../components/loop/LoopPage', () => ({ LoopPage: stub('loop-stub', 'data-issue') }));
vi.mock('../../components/work/merge/WorkMerge', () => ({
  WorkMerge: ({ project, query, onOpenProject }: { project: string | null; query: string; onOpenProject: (key: string) => void }) => (
    <button data-testid="merge-stub" data-project={project ?? ''} data-query={query} onClick={() => onOpenProject('Overdeck')} />
  ),
}));
vi.mock('../../components/MetricsPage', () => ({
  MetricsPage: ({ project, query }: { project?: string | null; query?: string }) => (
    <div data-testid="metrics-stub" data-project={project ?? ''} data-query={query ?? ''} />
  ),
}));
vi.mock('../../components/MetricsSummaryRow', () => ({ MetricsSummaryRow: () => null }));
vi.mock('../../components/BootstrapGate', () => ({ BootstrapGate: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('../../lib/registeredProjects', () => ({
  fetchRegisteredProjects: vi.fn(async () => [
    { key: 'overdeck', name: 'Overdeck', path: '/p/overdeck' },
    { key: 'myn', name: 'Mind Your Now', path: '/p/myn' },
  ]),
}));
vi.mock('../../lib/experimentalFeatures', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/experimentalFeatures')>()),
  fetchExperimentalFeaturesEnabled: vi.fn(async () => experimental),
}));
vi.mock('../../components/feedback/FeedbackView', () => ({
  FeedbackView: ({ project, query }: { project: string | null; query: string }) => (
    <div data-testid="feedback-stub" data-project={project ?? ''} data-query={query} />
  ),
}));
vi.mock('../../components/feedback/feedbackApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../components/feedback/feedbackApi')>()),
  useFeedbackEnabledProjects: () => feedbackEnabled,
}));
vi.mock('../../lib/selectors/needsYou', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/selectors/needsYou')>()),
  useNeedsYouItems: () => needsItems,
}));

/** Mirrors App: a tab change pushes the work tab's URL; Back re-reads the tab from the path. */
interface HostProps { onOpenSettings?: () => void; onOpenProject?: (key: string) => void }
function Host({ onOpenSettings = () => {}, onOpenProject = () => {} }: HostProps) {
  const [tab, setTab] = useState<WorkTab>(() => getTabFromPath() as WorkTab);
  useEffect(() => {
    const onPopState = () => {
      normalizeCurrentRoute();
      setTab(getTabFromPath() as WorkTab);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  const onTabChange = (next: Tab) => {
    if (!isWorkTab(next)) return;
    window.history.pushState({ tab: next }, '', workUrlForTab(next));
    setTab(next);
  };
  return (
    <WorkView
      view={WORK_VIEW_BY_TAB[tab]}
      onTabChange={onTabChange}
      onSearchOpen={() => {}}
      onOpenIssue={() => {}}
      onOpenProject={onOpenProject}
      onOpenSettings={onOpenSettings}
    />
  );
}

function renderHost(path: string, props: HostProps = {}) {
  window.history.replaceState(null, '', path);
  normalizeCurrentRoute();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Host {...props} />
    </QueryClientProvider>,
  );
}

function currentUrl(): string {
  return `${window.location.pathname}${window.location.search}`;
}

function needsItem(key: string, projectKey: string, title: string, issueId: string): NeedsYouItem {
  return { key, kind: 'pending-input', title, ask: 'Approve?', issueId, projectKey, since: '2026-12-13T00:00:00.000Z', open: () => {} } as NeedsYouItem;
}

async function projectsLoaded() {
  await screen.findByRole('option', { name: 'Overdeck' });
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
  experimental = true;
  needsItems = [];
  feedbackEnabled = { projects: [], loaded: true };
  sessionStorage.clear();
  useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } } as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('WorkView (PAN-6510)', () => {
  it('work applies the configured behavior', async () => {
    // Legacy routes open their Work view.
    for (const [path, testId] of [['/board', 'board-stub'], ['/pipeline', 'list-stub'], ['/loop', 'loop-stub'], ['/metrics', 'metrics-stub']] as const) {
      const { unmount } = renderHost(path);
      expect(await screen.findByTestId(testId)).toBeInTheDocument();
      expect(window.location.pathname.startsWith('/work/')).toBe(true);
      unmount();
    }

    needsItems = [
      needsItem('a', 'overdeck', 'Fix the build', 'PAN-9'),
      needsItem('b', 'myn', 'Rotate keys', 'MIN-4'),
    ];
    renderHost('/work/board');
    await projectsLoaded();
    expect(screen.queryByTestId('work-filter-indicator')).toBeNull();

    // The header sets the shared project and query; the view receives them.
    fireEvent.change(screen.getByTestId('work-project'), { target: { value: 'overdeck' } });
    fireEvent.change(screen.getByTestId('work-search'), { target: { value: 'fix' } });
    expect(currentUrl()).toBe('/work/board?project=overdeck&q=fix');
    expect(screen.getByTestId('board-stub').dataset).toMatchObject({ project: 'overdeck', query: 'fix' });
    expect(screen.getByTestId('work-filter-indicator')).toHaveTextContent('Filtered by Overdeck matching “fix” · 1 waiting for you hidden by this filter');

    // The selected issue survives a view switch by click.
    act(() => useDashboardStore.getState().openIssue('PAN-2'));
    fireEvent.click(screen.getByTestId('work-tab-list'));
    expect(window.location.pathname).toBe('/work/list');
    expect(new URLSearchParams(window.location.search).get('issue')).toBe('PAN-2');
    expect(screen.getByTestId('list-stub').dataset).toMatchObject({ project: 'overdeck', query: 'fix' });
    expect(screen.getByTestId('work-tab-list')).toHaveAttribute('aria-selected', 'true');

    // ArrowRight on a focused tab moves to and activates the next tab, and owns the key.
    const seen: boolean[] = [];
    const onDocumentKey = (event: KeyboardEvent) => seen.push(event.defaultPrevented);
    document.addEventListener('keydown', onDocumentKey);
    screen.getByTestId('work-tab-list').focus();
    fireEvent.keyDown(screen.getByTestId('work-tab-list'), { key: 'ArrowRight' });
    document.removeEventListener('keydown', onDocumentKey);
    expect(seen).toEqual([true]);
    expect((await screen.findByTestId('merge-stub')).dataset).toMatchObject({ project: 'overdeck', query: 'fix' });
    expect(document.activeElement).toBe(screen.getByTestId('work-tab-merge'));
    fireEvent.click(screen.getByTestId('work-tab-list'));
    fireEvent.click(screen.getByTestId('work-tab-loop'));
    screen.getByTestId('work-tab-loop').focus();
    expect(screen.getByTestId('loop-stub').dataset).toMatchObject({ project: 'overdeck', query: 'fix' });
    expect(document.activeElement).toBe(screen.getByTestId('work-tab-loop'));

    // A filter change replaces the Loop entry; Back restores List with its own project and query.
    fireEvent.change(screen.getByTestId('work-project'), { target: { value: 'myn' } });
    expect(screen.getByTestId('loop-stub').dataset.project).toBe('myn');
    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(window.location.pathname).toBe('/work/list'));
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByTestId('list-stub')).toHaveAttribute('data-project', 'overdeck');
    expect(screen.getByTestId('list-stub')).toHaveAttribute('data-query', 'fix');

    // Closing the drawer focuses the closed issue's row in the visible view.
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    act(() => useDashboardStore.getState().closeIssue());
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(document.activeElement).toHaveAttribute('data-issue-id', 'PAN-2');
    expect(document.activeElement).toHaveAttribute('tabindex', '-1');
  });

  it('PAN-8036: closing the drawer leaves the focus at the place that opened the issue, when it stands there twice', async () => {
    renderHost('/work/list');
    const panel = (await screen.findByTestId('list-stub')).closest('#work-panel')!;
    const second = document.createElement('a');
    second.href = '/issues/PAN-2';
    panel.append(second);
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const openAndClose = (...issues: string[]) => {
      second.focus();
      for (const issue of issues) act(() => useDashboardStore.getState().openIssue(issue));
      focus.mockClear();
      act(() => useDashboardStore.getState().closeIssue());
      act(() => { vi.advanceTimersToNextFrame(); });
    };
    openAndClose('PAN-2');
    expect(document.activeElement).toBe(second);
    // After a step to another issue in the drawer, the row of that issue has the focus, and the page does not move.
    openAndClose('PAN-1', 'PAN-2');
    expect(document.activeElement).toHaveAttribute('data-issue-id', 'PAN-2');
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    focus.mockRestore();
  });

  it('work preserves state on refusal or retry', async () => {
    experimental = false;
    const onOpenSettings = vi.fn();
    const { unmount } = renderHost('/work/analytics?project=overdeck&q=x', { onOpenSettings });

    expect(await screen.findByTestId('work-analytics-unavailable')).toHaveTextContent(
      'Analytics is an experimental view. Turn on Experimental features in Settings to use it.',
    );
    expect(screen.queryByTestId('work-tab-analytics')).toBeNull();
    expect(currentUrl()).toBe('/work/analytics?project=overdeck&q=x');
    // With no Analytics tab, Board is the tab list's keyboard stop.
    expect(screen.getByTestId('work-tab-board')).toHaveAttribute('tabindex', '0');
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    unmount();

    // Board, List and Loop need no opt-in.
    renderHost('/work/board');
    expect(await screen.findByTestId('board-stub')).toBeInTheDocument();
    const push = vi.spyOn(window.history, 'pushState');
    const replace = vi.spyOn(window.history, 'replaceState');
    fireEvent.click(screen.getByTestId('work-tab-board'));
    fireEvent.click(screen.getByTestId('work-tab-board'));
    expect(push).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('work-search'), { target: { value: 'abc' } });
    fireEvent.change(screen.getByTestId('work-search'), { target: { value: 'abc' } });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('work-tab-list'));
    expect(await screen.findByTestId('list-stub')).toHaveAttribute('data-query', 'abc');
    fireEvent.click(screen.getByTestId('work-tab-loop'));
    expect(await screen.findByTestId('loop-stub')).toHaveAttribute('data-query', 'abc');
  });

  it('shows a loading line for Analytics while the setting loads', () => {
    renderHost('/work/analytics');
    expect(screen.getByTestId('work-analytics-loading')).toHaveTextContent('Loading…');
  });

  it('names an unregistered project instead of hiding work silently', async () => {
    renderHost('/work/board?project=ghost');
    expect(await screen.findByRole('option', { name: 'Unknown project: ghost' })).toBeInTheDocument();
    expect(screen.getByTestId('work-project')).toHaveValue('ghost');
    expect(screen.getByTestId('work-filter-indicator')).toHaveTextContent('Project ghost is not registered.');

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(currentUrl()).toBe('/work/board');
    expect(screen.queryByTestId('work-filter-indicator')).toBeNull();
  });

  it('keeps j off the Board and List handlers while the project select has focus', async () => {
    renderHost('/work/board');
    await projectsLoaded();
    const onDocumentKey = vi.fn();
    document.addEventListener('keydown', onDocumentKey);
    fireEvent.keyDown(screen.getByTestId('work-project'), { key: 'j' });
    document.removeEventListener('keydown', onDocumentKey);
    expect(onDocumentKey).not.toHaveBeenCalled();
  });

  it('PAN-6522: hides Feedback with no enabled project and explains a direct link', async () => {
    renderHost('/work/feedback');
    expect(await screen.findByTestId('work-feedback-unavailable')).toHaveTextContent('Customer feedback is off for every project.');
    expect(screen.getByTestId('work-feedback-unavailable')).toHaveTextContent('enabled: true');
    expect(screen.queryByTestId('work-tab-feedback')).toBeNull();
    expect(window.location.pathname).toBe('/work/feedback');
  });

  it('PAN-6522: shows a loading line while the enabled list loads', () => {
    feedbackEnabled = { projects: [], loaded: false };
    renderHost('/work/feedback');
    expect(screen.getByTestId('work-feedback-loading')).toBeInTheDocument();
  });

  it('PAN-8036: the old address of Awaiting Merge opens Merge, and a project of the train opens', async () => {
    const onOpenProject = vi.fn();
    renderHost('/awaiting-merge?project=myn&q=login', { onOpenProject });
    expect(currentUrl()).toBe('/work/merge?project=myn&q=login');
    const page = await screen.findByTestId('merge-stub');
    expect(page.dataset).toMatchObject({ project: 'myn', query: 'login' });
    expect(screen.getByTestId('work-tab-merge')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(page);
    expect(onOpenProject).toHaveBeenCalledWith('Overdeck');
  });

  it('PAN-6522: reaches Feedback with ArrowRight and passes the project and query', async () => {
    feedbackEnabled = { projects: [{ projectKey: 'overdeck', name: 'Overdeck' }], loaded: true };
    renderHost('/work/loop?project=overdeck&q=csv');
    await screen.findByTestId('work-tab-analytics');
    expect(screen.getByTestId('work-tab-feedback')).toHaveTextContent('Feedback');
    fireEvent.keyDown(screen.getByTestId('work-tab-loop'), { key: 'ArrowRight' });
    expect(await screen.findByTestId('metrics-stub')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('work-tab-analytics'), { key: 'ArrowRight' });
    const panel = await screen.findByTestId('feedback-stub');
    expect(screen.getByTestId('work-tab-feedback')).toHaveAttribute('aria-selected', 'true');
    expect(panel.dataset).toMatchObject({ project: 'overdeck', query: 'csv' });
    expect(currentUrl()).toBe('/work/feedback?project=overdeck&q=csv');
  });

  it('moves with Home and End and wraps with ArrowLeft', async () => {
    renderHost('/work/board');
    await screen.findByTestId('work-tab-analytics');
    fireEvent.keyDown(screen.getByTestId('work-tab-board'), { key: 'ArrowLeft' });
    expect(await screen.findByTestId('metrics-stub')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('work-tab-analytics'), { key: 'Home' });
    expect(await screen.findByTestId('board-stub')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('work-tab-board'), { key: 'End' });
    expect(await screen.findByTestId('metrics-stub')).toBeInTheDocument();
  });

  it('PAN-6519: Analytics passes the URL project and search to MetricsPage', async () => {
    renderHost('/work/analytics?project=overdeck&q=pan-12');
    const metrics = await screen.findByTestId('metrics-stub');
    expect(metrics).toHaveAttribute('data-project', 'overdeck');
    expect(metrics).toHaveAttribute('data-query', 'pan-12');
  });

  it('PAN-8035: the line names the filters of the bar on Board and List, and Clear filters takes all of them away', async () => {
    renderHost('/work/board?project=overdeck&q=fix&phase=building&blocked=1&issue=PAN-1');
    await projectsLoaded();
    const line = () => screen.getByTestId('work-filter-indicator');
    expect(line()).toHaveTextContent('Filtered by Overdeck matching “fix” · Only Building, blocked');
    // Loop reads no filter of the bar. It carries them, and neither names nor clears them.
    fireEvent.click(screen.getByTestId('work-tab-loop'));
    expect(line()).toHaveTextContent(/^Filtered by Overdeck matching “fix”Clear filters$/);
    expect(new URLSearchParams(window.location.search).get('phase')).toBe('building');
    fireEvent.click(screen.getByTestId('work-tab-list'));
    act(() => setWorkFilter({ filters: { show: 'canceled', sort: 'open', group: 'label', closedOut: true } }));
    expect(line()).toHaveTextContent('· Only canceled issues');
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(currentUrl()).toBe('/work/list?issue=PAN-1');
    expect(screen.queryByTestId('work-filter-indicator')).toBeNull();
  });

  it('PAN-8035: a failed project list is asked again after 30 seconds, and not because the layout changes', async () => {
    vi.useFakeTimers();
    const read = vi.mocked(fetchRegisteredProjects);
    read.mockClear();
    read.mockRejectedValueOnce(new Error('HTTP 503'));
    renderHost('/work/board');
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('work-filter-indicator')).toHaveTextContent('Overdeck could not read the projects. It asks again in 30 seconds.');
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    for (const tab of ['list', 'board', 'loop', 'list']) {
      fireEvent.click(screen.getByTestId(`work-tab-${tab}`));
      await act(async () => { await vi.advanceTimersByTimeAsync(7_000); });
    }
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('option', { name: 'Overdeck' })).toBeInTheDocument();
    expect(screen.queryByTestId('work-filter-indicator')).toBeNull();
  });
});
