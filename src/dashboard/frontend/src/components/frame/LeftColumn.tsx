/**
 * LeftColumn — the one left column that replaces the Sidebar and the Command
 * Deck's own column (PAN-5293 F-D3, F-D18). Top to bottom: project switcher
 * (always visible), a nav block (LeftNav, New conversation) that scrolls
 * inside itself and is drag-resizable by its top divider (PAN-6600 WI-1),
 * the Workspaces block with its own divider when it has rows (PAN-7144),
 * then two independently scrolling panes — Conversations, then Issues —
 * divided by a split divider (PAN-6600 WI-2), then the footer.
 * It shows the selected project's lists on every route.
 *
 * Width 264 px by default, drag-resizable 240–640 px on its right edge,
 * collapsible to 48 px with `[`, all persisted per viewer. Below 900 px it is
 * a drawer: hidden until "Open navigation", closed by its overlay or by any
 * navigation. It also mounts DeckDataHost (the session-tree subscription)
 * and DeckDialogsHost (fork modal, Plan dialog).
 */

import {
  useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent,
} from 'react';
import type { Tab } from '../Header';
import { useShortcut, type ShortcutDef } from '../../lib/shortcuts/registry';
import { useCommandDeckSelection } from '../../lib/commandDeckSelection';
import { ProjectSwitcher } from './ProjectSwitcher';
import { LeftNav } from './LeftNav';
import { NewConversationButton } from './NewConversationButton';
import { ConversationsSection } from './ConversationsSection';
import { IssuesSection } from './IssuesSection';
import { WorkspacesBlock, useWorkspacesHeight } from './WorkspacesBlock';
import { LeftColumnFooter } from './LeftColumnFooter';
import { PlanUsageWidget } from '../plan-usage/PlanUsageWidget';
import { useUsageLimitToasts } from '../plan-usage/useUsageLimitToasts';
import { useDeckNavigation } from './deck/deckNavigation';
import { DeckDataHost } from './deck/DeckDataHost';
import { DeckDialogsHost } from './deck/DeckDialogsHost';
import { ALL_PROJECTS_KEY } from '../../lib/deckKeys';
import { ColumnDivider, useColumnDividers } from './columnDividers';
import { useOverlayPanel } from './useOverlayPanel';

import {
  LEFT_COLUMN_COLLAPSED_KEY, LEFT_COLUMN_COLLAPSED_WIDTH, LEFT_COLUMN_WIDTH_KEY, PAGE_MIN_WIDTH,
  clampLeftColumnWidth as clampWidth, readLeftColumnCollapsed as readCollapsed, readLeftColumnWidth as readWidth,
} from './sidePanelFit';

// PAN-6977: the width constants and readers live in sidePanelFit.ts; the keys stay importable from here.
export { LEFT_COLUMN_COLLAPSED_KEY, LEFT_COLUMN_WIDTH_KEY } from './sidePanelFit';
/** Below this window width the column is a drawer. */
export const LEFT_COLUMN_DRAWER_QUERY = '(max-width: 899px)';
/** The app bar's "Open navigation" button (AppChrome) dispatches this window event. */
export const OPEN_LEFT_COLUMN_EVENT = 'overdeck:open-left-column';

/**
 * PAN-7144: who gives way when the column is short — Workspaces, then the
 * lists (Issues first: the conversation pane has its own minimum), then
 * navigation. Each weight is large enough that the next block only shrinks
 * once the one before it is at its minimum.
 */
const COLUMN_SHRINK = { workspaces: 1_000_000, lists: 1_000, navigation: 1 };

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const list = window.matchMedia(query);
    const onChange = () => setMatches(list.matches);
    onChange();
    list.addEventListener?.('change', onChange);
    return () => list.removeEventListener?.('change', onChange);
  }, [query]);
  return matches;
}

export interface LeftColumnProps {
  activeTab: Tab;
  selectedProject: string | null;
  /** PAN-6979: the workspace page on screen, so its Workspaces row reads as current. */
  selectedWorkspaceId?: string | null;
  /** PAN-7139: the epic whose page is on screen. */
  selectedEpicKey?: string | null;
  onTabChange: (tab: Tab) => void;
  onNewProject: () => void;
  onNewWorkspace: (projectKey?: string) => void;
  onOpenUpdater: () => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenShortcuts: () => void;
}

export function LeftColumn({
  activeTab, selectedProject, onTabChange, onNewProject, onNewWorkspace, onOpenUpdater, onSelectWorkspace, onOpenShortcuts, selectedWorkspaceId = null, selectedEpicKey = null,
}: LeftColumnProps) {
  const { selectProject, openInDeck } = useDeckNavigation();
  const [width, setWidth] = useState(readWidth);
  const [collapsedPref, setCollapsedPref] = useState(readCollapsed);
  const isDrawer = useMediaQuery(LEFT_COLUMN_DRAWER_QUERY);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // The drawer always shows the full column.
  const collapsed = collapsedPref && !isDrawer;

  const toggleCollapsed = useCallback(() => {
    setCollapsedPref((prev) => {
      const next = !prev;
      try { localStorage.setItem(LEFT_COLUMN_COLLAPSED_KEY, String(next)); } catch { /* storage unavailable */ }
      return next;
    });
  }, []);
  useShortcut(useMemo((): ShortcutDef => ({
    id: 'frame.collapse', keys: { mac: '[', other: '[' }, scope: 'not-editing', label: 'Collapse left column',
    group: 'General', run: () => toggleCollapsed(),
  }), [toggleCollapsed]));

  useEffect(() => {
    const open = () => setDrawerOpen(true);
    window.addEventListener(OPEN_LEFT_COLUMN_EVENT, open);
    return () => window.removeEventListener(OPEN_LEFT_COLUMN_EVENT, open);
  }, []);

  // Any navigation closes the drawer: a route, project or selection change, and a move between two workspaces or epics.
  const selectedConversation = useCommandDeckSelection((s) => s.selectedConversation);
  useUsageLimitToasts(); // PAN-6057: one toast per newly held session
  const selectedFeature = useCommandDeckSelection((s) => s.selectedFeature);
  useEffect(() => {
    setDrawerOpen(false);
  }, [activeTab, selectedProject, selectedConversation, selectedFeature, selectedWorkspaceId, selectedEpicKey]);

  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const widthRef = useRef(width);
  widthRef.current = width;
  const handleResizeStart = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    // PAN-6977: start from the rendered width, which the page's 480 px may hold below the saved one.
    const startWidth = event.currentTarget.parentElement?.getBoundingClientRect().width || widthRef.current;
    dragRef.current = { startX: event.clientX, startWidth };
    const onMove = (move: MouseEvent) => {
      if (!dragRef.current) return;
      setWidth(clampWidth(dragRef.current.startWidth + move.clientX - dragRef.current.startX));
    };
    const onUp = () => {
      dragRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      try { localStorage.setItem(LEFT_COLUMN_WIDTH_KEY, String(widthRef.current)); } catch { /* storage unavailable */ }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    document.body.style.cursor = 'col-resize';
  }, []);

  const shownWidth = collapsed ? LEFT_COLUMN_COLLAPSED_WIDTH : width;
  const hidden = isDrawer && !drawerOpen;
  const panelRef = useRef<HTMLElement | null>(null);
  useOverlayPanel({ panelRef, active: isDrawer && drawerOpen, level: 1, onClose: () => setDrawerOpen(false) });

  // Shown for Project, No project deck and All projects deck; hidden for no project
  // selected, the drawer and the collapsed rail (PAN-6600 FR-6).
  const topDividerShown = !collapsed && !isDrawer && selectedProject !== null;
  // Issues and Workspaces belong to one project, so the All projects deck has no lower pane.
  const hasLower = selectedProject !== null && selectedProject !== ALL_PROJECTS_KEY;
  const splitShown = !collapsed && !isDrawer && hasLower;
  const {
    topRef, topContentRef, topHeight, topDivider, topValueNow, topValueMin, topValueMax,
    listsRef, convRef, lowerContentRef, split, splitDivider, splitValueNow, splitValueMin, splitValueMax, lowerNatural,
  } = useColumnDividers(collapsed, hasLower);
  const [workspacesHeight, setWorkspacesHeight] = useWorkspacesHeight();
  const convStyle: CSSProperties = !hasLower
    ? { flex: '1 1 0' }
    : splitShown && split !== null
      // PAN-6977: may shrink, so the lower pane is never pushed out of the column; PAN-7144: but not below its minimum.
      ? { flex: `0 1 ${split}%`, minHeight: 'min(160px, 85%)' }
      : { flex: '0 1 auto', maxHeight: lowerNatural === null ? '60%' : `max(60%, min(200px, 85%), calc(100% - ${lowerNatural}px))` };

  return (
    <>
      <DeckDataHost />
      <DeckDialogsHost selectedProject={selectedProject} />
      {isDrawer && drawerOpen && (
        <div data-testid="left-column-overlay" className="fixed inset-0 z-40 bg-black/40" onClick={() => setDrawerOpen(false)} />
      )}
      <aside
        ref={panelRef}
        data-testid="left-column"
        data-collapsed={collapsed ? 'true' : undefined}
        aria-label="Navigation"
        aria-hidden={hidden || undefined}
        tabIndex={isDrawer ? -1 : undefined}
        // PAN-6977: the page keeps 480 px; the drawer keeps a strip of scrim to tap. shrink-0 holds the width.
        style={{ width: shownWidth, maxWidth: collapsed ? undefined : isDrawer ? 'calc(100vw - 48px)' : `calc(100vw - ${PAGE_MIN_WIDTH}px)` }}
        // A display class, not the hidden attribute: Tailwind's `flex` would override [hidden].
        className={`${hidden ? 'hidden' : 'flex'} h-full shrink-0 flex-col border-r border-border bg-card outline-none [--card:var(--nav)] ${isDrawer ? 'fixed inset-y-0 left-0 z-50 shadow-overlay' : 'relative'}`}
      >
        <div className={collapsed ? 'flex flex-col items-center px-1 pt-2' : 'shrink-0 px-2 pt-2'}>
          <ProjectSwitcher
            selectedProject={selectedProject}
            onSelectProject={(name) => selectProject(name)}
            onNewProject={onNewProject}
            onNewWorkspace={onNewWorkspace}
            collapsed={collapsed}
          />
        </div>
        {collapsed ? (
          <div className="flex shrink-0 flex-col items-center gap-1 px-1 pt-1 pb-2">
            <LeftNav
              activeTab={activeTab}
              selectedProject={selectedProject}
              onTabChange={onTabChange}
              onOpenProjectHome={() => selectProject(selectedProject)}
              onOpenProjectDeck={() => { if (selectedProject) openInDeck({ projectKey: selectedProject }); }}
              collapsed={collapsed}
            />
            <NewConversationButton selectedProject={selectedProject} collapsed={collapsed} />
          </div>
        ) : (
          <>
            <div
              ref={topRef}
              data-testid="left-column-top"
              className="min-h-16 overflow-y-auto"
              style={{ flex: `0 ${COLUMN_SHRINK.navigation} auto`, maxHeight: topDividerShown ? topHeight ?? undefined : undefined }}
            >
              <div ref={topContentRef} data-testid="left-column-top-content" className="flex flex-col gap-1 px-2 pt-1 pb-2">
                <LeftNav
                  activeTab={activeTab}
                  selectedProject={selectedProject}
                  onTabChange={onTabChange}
                  onOpenProjectHome={() => selectProject(selectedProject)}
                  onOpenProjectDeck={() => { if (selectedProject) openInDeck({ projectKey: selectedProject }); }}
                  collapsed={collapsed}
                />
                {/* PAN-7144: pinned to the block's bottom edge, so a short nav block scrolls under it and never covers it. */}
                <div className="sticky bottom-0 z-[1] -mb-2 bg-card pb-2">
                  <NewConversationButton selectedProject={selectedProject} collapsed={collapsed} />
                </div>
              </div>
            </div>
            {topDividerShown && (
              <ColumnDivider
                label="Resize navigation height"
                testId="left-column-top-divider"
                line={topHeight !== null}
                valueNow={topValueNow}
                valueMin={topValueMin}
                valueMax={topValueMax}
                {...topDivider}
              />
            )}
          </>
        )}
        {!collapsed && (
          <WorkspacesBlock
            height={workspacesHeight}
            onHeightChange={setWorkspacesHeight}
            shrink={COLUMN_SHRINK.workspaces}
            selectedProject={selectedProject}
            selectedWorkspaceId={selectedWorkspaceId}
            selectedEpicKey={selectedEpicKey}
            onSelectWorkspace={onSelectWorkspace}
            onNewWorkspace={onNewWorkspace}
            onOpenAllWorkspaces={() => onTabChange('workspaces')}
          />
        )}
        {!collapsed && (
          <div
            ref={listsRef}
            data-testid="left-column-lists"
            className={`flex flex-col ${hasLower ? 'min-h-[min(240px,45%)] has-[[data-membership-alert]]:min-h-[min(390px,65%)]' : 'min-h-[min(200px,45%)]'}`}
            // The default share keeps conversations taller than Workspaces; a dragged Workspaces height may take all but the minimum.
            style={{ flex: `1 ${COLUMN_SHRINK.lists} ${selectedProject !== null && workspacesHeight === null ? 'max(42%, 320px)' : '0px'}` }}
          >
            <div ref={convRef} className="min-h-0 overflow-y-auto" data-testid="left-column-conversations" style={convStyle}>
              {selectedProject === null ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">Pick a project to see its conversations and issues</p>
              ) : (
                <ConversationsSection selectedProject={selectedProject} />
              )}
            </div>
            {splitShown && (
              <ColumnDivider
                label="Resize conversation list"
                testId="left-column-split-divider"
                line
                valueNow={splitValueNow}
                valueMin={splitValueMin}
                valueMax={splitValueMax}
                {...splitDivider}
              />
            )}
            {/* PAN-5343 H-D4: issues belong to one project, so the All projects deck has no lower pane. */}
            {hasLower && (
              <div className="min-h-0 overflow-y-auto has-[[data-membership-alert]]:min-h-[min(190px,65%)]" data-testid="left-column-lower" style={{ flex: '1 1 0' }}>
                <div ref={lowerContentRef}>
                  <IssuesSection selectedProject={selectedProject} />
                </div>
              </div>
            )}
          </div>
        )}
        {collapsed && <div className="flex-1" />}
        <PlanUsageWidget collapsed={collapsed} drawer={isDrawer} />
        <LeftColumnFooter
          activeTab={activeTab}
          onTabChange={onTabChange}
          onOpenUpdater={onOpenUpdater}
          onOpenShortcuts={onOpenShortcuts}
          collapsed={collapsed}
        />
        {!collapsed && !isDrawer && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize navigation"
            data-testid="left-column-resize"
            onMouseDown={handleResizeStart}
            className="absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize"
          />
        )}
      </aside>
    </>
  );
}
