import { useEffect, useRef, useState } from 'react';

import { Maximize2, X } from 'lucide-react';
import { selectIsBootstrapped, useDashboardStore } from '../../lib/store';
import { useOpenClaim } from '../../lib/openProjects';
import { cn } from '../../lib/utils';
import DrawerActionBar from './DrawerActionBar';
import { DRAWER_PANEL_CLASS, DRAWER_SCRIM_CLASS } from './drawerFrame';
import { TrackerButton } from '../issue-link/TrackerButton';
import { useOpenFullPage } from '../issue-link/useOpenFullPage';
import { IssueDetail, type IssueDetailTabId } from '../issue-detail/IssueDetail';
import { useDrawerData } from './useDrawerData';
import { useDrawerFocus } from './useDrawerFocus';
import { useDrawerKeys } from './useDrawerKeys';
import { IssueView } from '../issue-view/IssueView';
import { IssueTitleRow } from '../issue-view/IssueTitleRow';
import { IssueProjectNotice } from '../issue-view/IssueProjectNotice';
import { IssueStartProblem } from '../issue-view/IssueStartProblem';
import { recordStatusBeside, useIssueProject } from '../issue-view/useIssueProject';
import { RowCloseButton } from './RowCloseButton';

function taskBadge(tasks: ReturnType<typeof useDrawerData>['tasks']) {
  if (tasks.length === 0) return '0/0';
  const done = tasks.filter((task) => task.status === 'done').length;
  return `${done}/${tasks.length}`;
}

/**
 * The drawer frame: scrim + slide-over + one-row header with the shared
 * action strip (PAN-5244). The anatomy (pipeline strip, tabs, panes) is
 * `<IssueDetail density="drawer">` — the ONE issue-detail component (PAN-2908
 * C-DETAIL); this file owns only routing and frame chrome.
 */
export function IssueDrawer() {
  const drawer = useDashboardStore((state) => state.drawer);
  useOpenClaim(drawer.issueId ? { issue: drawer.issueId } : null);
  const closeIssue = useDashboardStore((state) => state.closeIssue);
  const setDrawerTab = useDashboardStore((state) => state.setDrawerTab);
  const { issue, issueStatus, agents, derived, tasks } = useDrawerData();
  const openFullPage = useOpenFullPage(drawer.issueId);
  const panelRef = useRef<HTMLElement>(null);
  const onPanelKeyDown = useDrawerFocus(panelRef, drawer.issueId);
  useDrawerKeys(panelRef, drawer.issueId);
  const [closeSlot, setCloseSlot] = useState<HTMLDivElement | null>(null);
  const { state: projectState } = useIssueProject(drawer.issueId);

  const bootstrapped = useDashboardStore(selectIsBootstrapped);
  const resolvePendingDrawerTab = useDashboardStore((state) => state.resolvePendingDrawerTab);
  useEffect(() => {
    if (bootstrapped && drawer.tabSource === 'pending') resolvePendingDrawerTab();
  }, [bootstrapped, drawer.tabSource, resolvePendingDrawerTab]);

  useEffect(() => {
    if (!drawer.issueId) return;

    const onKeyDown = (event: KeyboardEvent) => {
      // PAN-5244: a popover inside the drawer that handles Escape calls
      // preventDefault(); that Escape closes the popover, not the drawer.
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // So does the drawer: a panel under it stays open on the same key.
      event.preventDefault();
      closeIssue();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeIssue, drawer.issueId]);

  useEffect(() => {
    if (!drawer.issueId) return;

    let rafId: number | null = null;
    let attempts = 0;
    const maxAttempts = 30;

    const tryScroll = () => {
      if (window.location.hash !== '#active-agent') return;
      const el = document.getElementById('active-agent');
      if (el) {
        el.scrollIntoView({ block: 'start' });
        return;
      }
      attempts++;
      if (attempts < maxAttempts) {
        rafId = window.requestAnimationFrame(tryScroll);
      }
    };

    const scrollToActive = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      attempts = 0;
      tryScroll();
    };

    scrollToActive();
    window.addEventListener('hashchange', scrollToActive);
    return () => {
      window.removeEventListener('hashchange', scrollToActive);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [drawer.issueId]);

  if (!drawer.issueId) return null;

  return (
    <div
      data-component="issue-drawer"
      data-testid="issue-drawer-scrim"
      className={DRAWER_SCRIM_CLASS}
      onClick={closeIssue}
    >
      {/* No transform utility at rest: a transformed ancestor, even identity scale-100,
          becomes the containing block of every position:fixed descendant (PAN-6321).
          The drawer scrolls as a whole when an open question leaves no room for the message box, as the page does (PAN-8026).
          With `whole-scroll:` it is the one scroller, in a narrow window (PAN-8083) and beside a long question (PAN-8265), without
          scroll anchoring: the browser holds on to something below a tab that is still loading and drags the view to the end. */}
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label={issue ? `Issue ${issue.identifier}` : `Issue ${drawer.issueId}`}
        data-testid="issue-drawer"
        data-issue-scroller=""
        className={cn(DRAWER_PANEL_CLASS, 'outline-none origin-right whole-scroll:[overflow-anchor:none] animate-[issue-drawer-slide-in_200ms_ease-in-out]')}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={onPanelKeyDown}
      >
        {/* PAN-8265: the ✕ stands here between the header and the row of tabs. Sticky, not fixed: over a fixed button the wheel
            does not scroll the drawer. */}
        <div ref={setCloseSlot} data-close-slot="" className="sticky top-0 z-40 hidden h-0 shrink-0 whole-scroll:block" />
        {/* PAN-7978: the key drops pending and failed actions of the issue before. */}
        <IssueView key={drawer.issueId} issueId={drawer.issueId} density="console" className="contents">
        {/* No z-* class on the header or the strip: a z-index would make each
            its own stacking context, and an open popover's click-away overlay
            must cover the whole drawer, header included. */}
        <header data-section="Header bar" className="shrink-0">
          <IssueTitleRow
            issueId={drawer.issueId}
            title={issue?.title ?? null}
            titleStatus={recordStatusBeside(issueStatus, projectState)}
            agents={agents}
            trackerStatus={issue?.status}
            actions={<div data-section="DrawerActionBar"><DrawerActionBar /></div>}
            notice={
              <>
                <IssueProjectNotice issueId={drawer.issueId} />
                {issue ? <IssueStartProblem issueId={issue.identifier} /> : null}
              </>
            }
            trailing={
              <span className="flex shrink-0 items-center gap-[10px]">
                <TrackerButton issueId={drawer.issueId} url={issue?.url ?? drawer.trackerUrl} data-testid="header-tracker-link" />
                {openFullPage && (
                  <button
                    type="button"
                    data-testid="drawer-full-page"
                    title="Full page"
                    aria-label="Full page"
                    className="inline-flex h-[26px] w-[26px] shrink-0 items-center justify-center whitespace-nowrap rounded-[var(--radius)] border border-border text-[12px] font-medium text-body-foreground transition-colors hover:bg-accent hover:text-foreground @[640px]:w-auto @[640px]:px-[9px]"
                    onClick={() => {
                      const { tab, tabSource, agentId } = drawer;
                      // Close first: the deck notes the address that it leaves, which must be the page's own.
                      closeIssue();
                      openFullPage({ ...(tabSource === 'pending' ? {} : { tab }), ...(agentId ? { agentId } : {}) });
                    }}
                  >
                    <Maximize2 aria-hidden className="h-[14px] w-[14px] @[640px]:hidden" />
                    <span aria-hidden className="hidden @[640px]:inline">Full page</span>
                  </button>
                )}
              </span>
            }
            close={(
              <button
                type="button"
                aria-label="Close issue drawer"
                data-drawer-close=""
                className="inline-flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-[var(--radius)] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onClick={closeIssue}
              >
                <X aria-hidden className="h-[14px] w-[14px]" />
              </button>
            )}
          />
        </header>
        <IssueDetail
          issueId={drawer.issueId}
          density="drawer"
          agents={agents}
          derived={derived}
          tab={drawer.tab}
          focusAgentId={drawer.agentId}
          onSelectTab={(tab: IssueDetailTabId) => setDrawerTab(tab)}
          tasksBadge={taskBadge(tasks)}
          rowEnd={<RowCloseButton onClose={closeIssue} gapSlot={closeSlot} />}
        />
        </IssueView>
      </aside>
    </div>
  );
}
