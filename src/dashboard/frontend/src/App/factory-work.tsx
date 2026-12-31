/**
 * The Work destination (PAN-6510): one page with Board, List, Merge, Loop, Analytics and Feedback tabs over
 * WorkIssues (Board and List are its two layouts, PAN-8035), WorkMerge (PAN-8036), LoopPage, MetricsPage and FeedbackView (PAN-6522). The header owns the shared Work
 * filters (project, search); the URL holds them (lib/work/workRoute.ts), so every view reads the
 * same project and query, and a filter is never active without the filter indicator saying so.
 *
 * Analytics stays an experimental view: with Experimental features off its tab is hidden and a
 * direct link shows an unavailable panel instead of bouncing to Home.
 *
 * Feedback (PAN-6522 D-19) shows only while at least one project has `feedback.enabled: true`; a
 * direct link while none has it shows `work-feedback-unavailable` with the projects.yaml snippet.
 * Its panel reads no store snapshot, so it is not wrapped in BootstrapGate.
 *
 * See docs/DASHBOARD-ARCHITECTURE.md "Work destination routes (PAN-6510)".
 */
import { countNeedsYou } from '@overdeck/contracts';
import { lazy, Suspense, useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';

import { BootstrapGate } from '../components/BootstrapGate';
import { fetchRegisteredProjects } from '../components/CommandDeck/UnknownProjectState';
import type { Tab } from '../components/Header';
import { WorkIssues } from '../components/work/WorkIssues';
import { FEEDBACK_CONFIG_SNIPPET, useFeedbackEnabledProjects } from '../components/feedback/feedbackApi';
import { KanbanSkeleton } from '../components/skeletons/KanbanSkeleton';
import { PipelineSkeleton } from '../components/skeletons/PipelineSkeleton';
import { fetchExperimentalFeaturesEnabled } from '../lib/experimentalFeatures';
import { stillReading, useNeedsYouGaps } from '../lib/needsYouPush';
import { useNeedsYouItems } from '../lib/selectors/needsYou';
import { NO_READ_ON_MOUNT_AFTER_FAILURE, readAgainInterval } from '../lib/readAgain';
import { useDashboardStore } from '../lib/store';
import { cn } from '../lib/utils';
import { workFilterWords } from '../lib/work/workFilterWords';
import {
  WORK_TAB_BY_VIEW,
  WORK_VIEWS,
  WORK_VIEW_LABELS,
  clearWorkFilters,
  matchesWorkQuery,
  rememberWorkUrl,
  setWorkFilter,
  useWorkFilters,
  useWorkRoute,
  type WorkView as WorkViewName,
} from '../lib/work/workRoute';

const MetricsPage = lazy(() => import('../components/MetricsPage').then((m) => ({ default: m.MetricsPage })));
const WorkMerge = lazy(() => import('../components/work/merge/WorkMerge').then((m) => ({ default: m.WorkMerge })));
const LoopPage = lazy(() => import('../components/loop/LoopPage').then((m) => ({ default: m.LoopPage })));
const FeedbackView = lazy(() => import('../components/feedback/FeedbackView').then((m) => ({ default: m.FeedbackView })));

export interface WorkViewProps {
  view: WorkViewName;
  onTabChange: (tab: Tab) => void;
  onSearchOpen: () => void;
  onOpenIssue: (issueId: string) => void;
  /** The name of a project on the merge train opens that project. */
  onOpenProject: (deckKey: string) => void;
  onOpenSettings: () => void;
  keyboardShortcutsDisabled?: boolean;
}

/** The key a Work tab acts on (D-16): the next tab to select, or null for keys it leaves alone. */
function tabForKey(key: string, current: WorkViewName, visible: readonly WorkViewName[]): WorkViewName | null {
  const index = visible.indexOf(current);
  const count = visible.length;
  if (index === -1 || count === 0) return null;
  switch (key) {
    case 'ArrowRight': return visible[(index + 1) % count];
    case 'ArrowLeft': return visible[(index - 1 + count) % count];
    case 'Home': return visible[0];
    case 'End': return visible[count - 1];
    case 'Enter':
    case ' ': return current;
    default: return null;
  }
}

function escapeAttr(value: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(value) : value.replace(/["\\]/g, '\\$&');
}

function PanelFallback({ view }: { view: WorkViewName }) {
  return view === 'board'
    ? <div className="h-full w-full overflow-auto p-6"><KanbanSkeleton /></div>
    : <PipelineSkeleton />;
}

export function WorkView({
  view,
  onTabChange,
  onSearchOpen,
  onOpenIssue,
  onOpenProject,
  onOpenSettings,
  keyboardShortcutsDisabled = false,
}: WorkViewProps) {
  const { project, query } = useWorkRoute();
  const drawerIssueId = useDashboardStore((state) => state.drawer.issueId);
  const needsItems = useNeedsYouItems();
  const needsReading = stillReading(useNeedsYouGaps());
  const experimentalQuery = useQuery({
    queryKey: ['settings', 'experimental-features'],
    queryFn: fetchExperimentalFeaturesEnabled,
    staleTime: 30_000,
  });
  const experimentalFeaturesEnabled = experimentalQuery.data === true;
  const filters = useWorkFilters();
  // It keeps the retries of the shared query. After them it asks again every 30 seconds, never because a layout mounts.
  const projectsQuery = useQuery({
    queryKey: ['registered-projects'],
    queryFn: fetchRegisteredProjects,
    ...NO_READ_ON_MOUNT_AFTER_FAILURE,
    refetchInterval: readAgainInterval(false),
  });
  const projectsFailed = projectsQuery.data === undefined && projectsQuery.errorUpdateCount > 0;
  const registered = Array.isArray(projectsQuery.data) ? projectsQuery.data : [];
  const projectOptions = [...registered].sort((a, b) => (a.name ?? a.key).localeCompare(b.name ?? b.key));
  const projectRow = project ? registered.find((row) => row.key === project) : undefined;
  // Decided only once the list has loaded, so a direct link never flashes "unknown".
  const unknownProject = Boolean(project) && projectsQuery.isSuccess && !projectRow;

  const feedbackEnabled = useFeedbackEnabledProjects();
  const feedbackProjects = feedbackEnabled.projects;
  const visibleViews = WORK_VIEWS.filter((v) => (v !== 'analytics' || experimentalFeaturesEnabled) && (v !== 'feedback' || feedbackProjects.length > 0));
  const viewIsVisible = visibleViews.includes(view);
  // The roving tab stop: the selected tab, or the first tab while the view has no tab (Analytics off).
  const tabStop = viewIsVisible ? view : visibleViews[0];

  const hiddenWaiting = !needsReading && (project || query)
    ? countNeedsYou(needsItems.filter((item) => (project && item.projectKey !== project) || !matchesWorkQuery([item.title, item.issueId], query)))
    : 0;

  // D-5: remember this Work URL so entering Work from elsewhere restores its project and query.
  useEffect(() => {
    if (window.location.pathname.startsWith('/work/')) rememberWorkUrl(`${window.location.pathname}${window.location.search}`);
  }, [view, project, query, drawerIssueId]);

  // D-6: when the issue drawer closes, focus the closed issue's row or card in the visible view. Merge shows an issue in
  // several parts, so the place that opened it, which has the focus back by now, goes before the first row (PAN-8036).
  const lastDrawerIssue = useRef<string | null>(null);
  const openedIssue = useRef<string | null>(null);
  useEffect(() => {
    if (drawerIssueId) {
      lastDrawerIssue.current = drawerIssueId;
      openedIssue.current ??= drawerIssueId;
      return;
    }
    const closed = lastDrawerIssue.current;
    lastDrawerIssue.current = null;
    const opened = openedIssue.current;
    openedIssue.current = null;
    if (!closed) return;
    const frame = window.requestAnimationFrame(() => {
      const id = escapeAttr(closed);
      const rows = `[data-issue-id="${id}"], [data-issue="${id}"]`;
      const panel = document.getElementById('work-panel');
      const opener = opened === closed && panel?.contains(document.activeElement) ? document.activeElement : null;
      const target = opener ? opener.closest<HTMLElement>(rows) : panel?.querySelector<HTMLElement>(rows);
      if (!target) return;
      if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [drawerIssueId]);

  function selectView(next: WorkViewName) {
    if (next !== view) onTabChange(WORK_TAB_BY_VIEW[next]);
  }

  function onTabsKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const current = target.dataset.workView as WorkViewName | undefined;
    if (!current || target.getAttribute('role') !== 'tab') return;
    const next = tabForKey(event.key, current, visibleViews);
    if (!next) return;
    // D-16: the Board, List and Loop key handlers skip events already handled here.
    event.preventDefault();
    selectView(next);
    document.getElementById(`work-tab-${next}`)?.focus();
  }

  function onHeaderKeyDown(event: KeyboardEvent<HTMLElement>) {
    // D-16: Board and List read j/k/Enter on any non-input target, a <select> included.
    if ((event.target as HTMLElement).tagName === 'SELECT') event.stopPropagation();
  }

  const projectLabel = projectRow?.name ?? project;
  const trimmedQuery = query.trim();
  const indicatorParts: string[] = [];
  if (project) indicatorParts.push(unknownProject ? `Project ${project} is not registered.` : `Filtered by ${projectLabel}`);
  if (trimmedQuery) indicatorParts.push(`${project ? 'matching' : 'Matching'} “${trimmedQuery}”`);

  // The other views read no filter of the bar, so they neither name nor clear it.
  const showsIssues = view === 'board' || view === 'list';
  const barWords = showsIssues ? workFilterWords(filters) : null;
  const filterText = [indicatorParts.join(' '), barWords].filter(Boolean).join(' · ');

  let panel: ReactNode;
  if (showsIssues) {
    panel = (
      <WorkIssues
        layout={view}
        project={project}
        query={query}
        keyboardShortcutsDisabled={keyboardShortcutsDisabled}
        onSearchOpen={onSearchOpen}
        onOpenIssue={onOpenIssue}
      />
    );
  } else if (view === 'merge') {
    panel = <WorkMerge project={project} query={query} onOpenProject={onOpenProject} />;
  } else if (view === 'loop') {
    panel = (
      <div className="h-full w-full overflow-hidden">
        <LoopPage keyboardShortcutsDisabled={keyboardShortcutsDisabled} project={project} query={query} />
      </div>
    );
  } else if (view === 'feedback') {
    if (feedbackProjects.length > 0) {
      panel = (
        <div className="h-full w-full overflow-auto">
          <FeedbackView project={project} query={query} />
        </div>
      );
    } else if (!feedbackEnabled.loaded) {
      panel = <p data-testid="work-feedback-loading" className="px-[22px] py-4 text-[13px] text-muted-foreground">Loading…</p>;
    } else {
      panel = (
        <div data-testid="work-feedback-unavailable" className="flex flex-col items-start gap-3 px-[22px] py-6 text-[13px] text-muted-foreground">
          <p>Customer feedback is off for every project.</p>
          <p>Turn it on for a project in projects.yaml:</p>
          <pre className="overflow-x-auto whitespace-pre rounded-[var(--radius-sm)] border border-border p-2 font-mono text-[11px] text-foreground">
            {FEEDBACK_CONFIG_SNIPPET}
          </pre>
        </div>
      );
    }
  } else if (experimentalQuery.isPending) {
    panel = <p data-testid="work-analytics-loading" className="px-[22px] py-4 text-[13px] text-muted-foreground">Loading…</p>;
  } else if (!experimentalFeaturesEnabled) {
    // Off, or the setting could not be read: an explicit unavailable panel, never a silent bounce.
    panel = (
      <div data-testid="work-analytics-unavailable" className="flex flex-col items-start gap-3 px-[22px] py-6 text-[13px] text-muted-foreground">
        <p>Analytics is an experimental view. Turn on Experimental features in Settings to use it.</p>
        <button
          type="button"
          onClick={onOpenSettings}
          className="rounded-[var(--radius-sm)] border border-border bg-card px-3 py-1.5 text-[12px] font-medium text-foreground hover:bg-accent"
        >
          Open Settings
        </button>
      </div>
    );
  } else {
    panel = (
      <div className="h-full w-full overflow-auto">
        <MetricsPage project={project} query={query} />
      </div>
    );
  }

  return (
    <section data-component="work-view" className="flex h-full w-full flex-col overflow-hidden bg-background">
      <header
        data-testid="work-header"
        onKeyDown={onHeaderKeyDown}
        className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-[22px] py-[10px]"
      >
        <h1 className="mr-2 text-[15px] font-semibold text-foreground">Work</h1>
        <div
          role="tablist"
          aria-label="Work views"
          data-testid="work-tabs"
          onKeyDown={onTabsKeyDown}
          className="flex items-center gap-[2px] rounded-[var(--radius-lg)] border border-border bg-card p-[2px]"
        >
          {visibleViews.map((v) => {
            const selected = v === view;
            return (
              <button
                key={v}
                type="button"
                role="tab"
                id={`work-tab-${v}`}
                data-testid={`work-tab-${v}`}
                data-work-view={v}
                aria-selected={selected}
                aria-controls="work-panel"
                tabIndex={v === tabStop ? 0 : -1}
                onClick={() => selectView(v)}
                className={cn(
                  'rounded-[calc(var(--radius-lg)-2px)] px-[10px] py-[5px] text-[12px] font-medium leading-none text-muted-foreground transition-colors hover:text-foreground',
                  selected && 'bg-accent text-foreground',
                )}
              >
                {WORK_VIEW_LABELS[v]}
              </button>
            );
          })}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <select
            aria-label="Project"
            data-testid="work-project"
            value={project ?? ''}
            onChange={(event) => setWorkFilter({ project: event.target.value || null })}
            className="h-[30px] rounded-[var(--radius-sm)] border border-border bg-card px-2.5 text-[12.5px] text-foreground"
          >
            <option value="">All projects</option>
            {projectOptions.map((row) => <option key={row.key} value={row.key}>{row.name ?? row.key}</option>)}
            {unknownProject && project ? <option value={project}>{`Unknown project: ${project}`}</option> : null}
          </select>
          <input
            type="search"
            aria-label="Find work"
            placeholder="Find work"
            data-testid="work-search"
            value={query}
            onChange={(event) => setWorkFilter({ query: event.target.value })}
            className="h-[30px] w-[220px] max-w-full rounded-[var(--radius-sm)] border border-border bg-card px-2.5 text-[12.5px] text-foreground placeholder:text-muted-foreground"
          />
        </div>
      </header>
      {filterText || projectsFailed ? (
        <div
          role="status"
          data-testid="work-filter-indicator"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-[22px] py-[6px] text-[12px] text-muted-foreground"
        >
          {filterText ? (
            <>
              <span>
                {filterText}
                {hiddenWaiting > 0 ? ` · ${hiddenWaiting} waiting for you hidden by this filter` : null}
              </span>
              <button
                type="button"
                onClick={() => (showsIssues ? clearWorkFilters() : setWorkFilter({ project: null, query: '' }))}
                className="text-[12px] font-medium text-foreground underline-offset-2 hover:underline"
              >
                Clear filters
              </button>
            </>
          ) : null}
          {projectsFailed ? <span>Overdeck could not read the projects. It asks again in 30 seconds.</span> : null}
        </div>
      ) : null}
      <div
        id="work-panel"
        role="tabpanel"
        aria-labelledby={viewIsVisible ? `work-tab-${view}` : undefined}
        aria-label={viewIsVisible ? undefined : WORK_VIEW_LABELS[view]}
        className="min-h-0 flex-1 overflow-hidden"
      >
        {view === 'analytics' || view === 'feedback' ? (
          <Suspense fallback={<PanelFallback view={view} />}>{panel}</Suspense>
        ) : (
          <BootstrapGate fallback={<PanelFallback view={view} />}>
            <Suspense fallback={<PanelFallback view={view} />}>{panel}</Suspense>
          </BootstrapGate>
        )}
      </div>
    </section>
  );
}
