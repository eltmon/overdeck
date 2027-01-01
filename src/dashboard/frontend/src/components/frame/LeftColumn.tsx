/**
 * LeftColumn — the left side of every route (PAN-5293 F-D3, F-D18; PAN-7480).
 * From left to right: LeftMenu (52 px of icons, or 204 px with names), then the
 * list column: the project line (switcher, New) and two lists, Conversations and
 * Issues, as tabs or both at once with a line between them (ListTabs). Both are
 * always mounted and laid out; each fills its pane and scrolls by itself. It
 * shows the selected project's lists on every route.
 *
 * The list column is 350 px wide by default, drag-resizable 200–480 px on its
 * right edge, and `[` folds it away; the menu stays, and then starts with the
 * project mark and New. All persisted per viewer. Below 900 px the whole is a
 * drawer: hidden until "Open navigation", closed by its overlay or by any
 * navigation. It also mounts DeckDataHost (the session-tree subscription)
 * and DeckDialogsHost (fork modal, Plan dialog).
 */

import {
  useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode,
} from 'react';
import type { Tab } from '../Header';
import { useShortcut, type ShortcutDef } from '../../lib/shortcuts/registry';
import { useCommandDeckSelection } from '../../lib/commandDeckSelection';
import { ProjectSwitcher } from './ProjectSwitcher';
import { LeftMenu } from './LeftMenu';
import { NewConversationButton, NewConversationTarget } from './NewConversationButton';
import { ConversationsSection } from './ConversationsSection';
import { IssuesSection } from './IssuesSection';
import { ListHeading, ListTabs, listPanelId, listTabId } from './ListTabs';
import { RESIZE_HANDLE_FOCUS, resizeHandleProps } from '../shared/resizeHandle';
import { TooltipProvider } from '../shared/Tooltip';
import { useUsageLimitToasts } from '../plan-usage/useUsageLimitToasts';
import { useDeckNavigation } from './deck/deckNavigation';
import { DeckDataHost } from './deck/DeckDataHost';
import { DeckDialogsHost } from './deck/DeckDialogsHost';
import { revealLeftList, useLeftLists, useProjectLists, type LeftList } from '../../lib/leftLists';
import { ColumnDivider, SPLIT_MAX, SPLIT_MIN, useListsSplit } from './columnDividers';
import { useOverlayPanel } from './useOverlayPanel';
import listStyles from './leftLists.module.css';

import {
  LEFT_COLUMN_COLLAPSED_KEY, LEFT_COLUMN_MAX_WIDTH, LEFT_COLUMN_MIN_WIDTH, LEFT_COLUMN_WIDTH_KEY, PAGE_MIN_WIDTH,
  clampLeftColumnWidth as clampWidth, readLeftColumnCollapsed as readCollapsed, readLeftColumnWidth as readWidth,
} from './sidePanelFit';

// PAN-6977: the width constants and readers live in sidePanelFit.ts; the keys stay importable from here.
export { LEFT_COLUMN_COLLAPSED_KEY, LEFT_COLUMN_WIDTH_KEY } from './sidePanelFit';
/** Below this window width the column is a drawer. */
export const LEFT_COLUMN_DRAWER_QUERY = '(max-width: 899px)';
/** The app bar's "Open navigation" button (AppChrome) dispatches this window event. */
export const OPEN_LEFT_COLUMN_EVENT = 'overdeck:open-left-column';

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
  /** PAN-6979: the workspace on screen, so its Workspaces row reads as current. */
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
    // The handle's parent is the list column. PAN-6977: start from the rendered width, which the page's 480 px may hold below the saved one.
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

  const hidden = isDrawer && !drawerOpen;
  const panelRef = useRef<HTMLElement | null>(null);
  useOverlayPanel({ panelRef, active: isDrawer && drawerOpen, level: 1, onClose: () => setDrawerOpen(false) });

  // A link without a project (`/conv/<id>`) opens its tab in the first project that is selected.
  const pendingReveal = useLeftLists((state) => state.pendingReveal);
  useEffect(() => {
    if (pendingReveal && selectedProject !== null) revealLeftList(selectedProject, pendingReveal);
  }, [pendingReveal, selectedProject]);

  const both = useLeftLists((state) => state.layout === 'both');
  const folded = useLeftLists((state) => state.folded);
  const { tab } = useProjectLists(selectedProject);
  const splitShown = !collapsed && both && !folded.conversations && !folded.issues;
  const { listsRef, convRef, split, splitDivider, splitValueNow } = useListsSplit(splitShown);
  const pane = (list: LeftList, content: ReactNode) => {
    const away = both ? folded[list] : tab !== list;
    const size = both ? (folded[list] ? listStyles.folded : listStyles.part) : away ? listStyles.behind : '';
    return (
      <div
        ref={list === 'conversations' ? convRef : undefined}
        id={listPanelId(list)}
        data-testid={listPanelId(list)}
        role={both ? undefined : 'tabpanel'}
        aria-labelledby={both ? undefined : listTabId(list)}
        inert={!both && away}
        className={`${listStyles.pane} ${size}`}
        // PAN-6977: a dragged share may shrink, so the other part is never pushed out of the column.
        style={list === 'conversations' && splitShown && split !== null ? { flex: `0 1 ${split}%` } : undefined}
      >
        {both && <ListHeading list={list} selectedProject={selectedProject} />}
        <div className={listStyles.body} inert={both && away}>{content}</div>
      </div>
    );
  };

  const switcher = (markOnly: boolean) => (
    <ProjectSwitcher
      selectedProject={selectedProject}
      onSelectProject={(name) => selectProject(name)}
      onNewProject={onNewProject}
      onNewWorkspace={onNewWorkspace}
      collapsed={markOnly}
    />
  );

  return (
    <TooltipProvider delayDuration={300}>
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
        style={{ maxWidth: isDrawer ? 'calc(100vw - 48px)' : `calc(100vw - ${PAGE_MIN_WIDTH}px)` }}
        // A display class, not the hidden attribute: Tailwind's `flex` would override [hidden].
        // Not `relative` beside the page: with it Chrome builds the layers of the working rows' animations
        // three times as slowly on each scroll step (docs/design/pan-7480/after.json).
        className={`${hidden ? 'hidden' : 'flex'} h-full shrink-0 bg-card outline-none [--card:var(--nav)] ${isDrawer ? 'fixed inset-y-0 left-0 z-50 shadow-overlay' : ''}`}
      >
        <LeftMenu
          activeTab={activeTab}
          selectedProject={selectedProject}
          onTabChange={onTabChange}
          onOpenProjectHome={() => selectProject(selectedProject)}
          onOpenProjectDeck={() => { if (selectedProject) openInDeck({ projectKey: selectedProject }); }}
          onOpenUpdater={onOpenUpdater}
          onOpenShortcuts={onOpenShortcuts}
          drawer={isDrawer}
          drawerOpen={drawerOpen}
          head={collapsed ? (menuOpen) => (
            <>
              <div className="flex shrink-0">{switcher(!menuOpen)}</div>
              <NewConversationButton selectedProject={selectedProject} menuOpen={menuOpen} />
            </>
          ) : undefined}
        />
        {!collapsed && (
          <div
            data-testid="left-column-lists"
            className="relative flex min-w-0 flex-col border-r border-border"
            // PAN-7480: the saved width is this column's own; it gives way so that the page keeps its room.
            style={{ width, flex: '0 1 auto' }}
          >
            <div className="shrink-0 [container:project-line/inline-size]">
              <div className="flex items-start gap-1.5 px-2 pt-2 pb-1.5">
                {switcher(false)}
                <NewConversationButton selectedProject={selectedProject} />
              </div>
              <NewConversationTarget selectedProject={selectedProject} />
            </div>
            <div ref={listsRef} data-testid="left-column-panes" className={listStyles.area}>
              <ListTabs selectedProject={selectedProject} />
              {pane('conversations', <ConversationsSection selectedProject={selectedProject} />)}
              {splitShown && (
                <ColumnDivider
                  label="Resize conversation list"
                  testId="left-column-split-divider"
                  line
                  valueNow={splitValueNow}
                  valueMin={SPLIT_MIN}
                  valueMax={SPLIT_MAX}
                  {...splitDivider}
                />
              )}
              {pane('issues', (
                <IssuesSection
                  selectedProject={selectedProject}
                  selectedWorkspaceId={selectedWorkspaceId}
                  selectedIssueId={activeTab === 'command-deck' ? selectedFeature : null}
                  selectedEpicKey={selectedEpicKey}
                  onSelectWorkspace={onSelectWorkspace}
                  onNewWorkspace={onNewWorkspace}
                  onOpenAllWorkspaces={() => onTabChange('workspaces')}
                />
              ))}
            </div>
            {!isDrawer && (
              <div
                {...resizeHandleProps({
                  label: 'Resize lists', orientation: 'vertical', grow: 'ArrowRight', step: 16,
                  value: width, min: LEFT_COLUMN_MIN_WIDTH, max: LEFT_COLUMN_MAX_WIDTH,
                  measure: (handle) => handle.parentElement?.getBoundingClientRect().width ?? 0,
                  onResize: (next) => {
                    setWidth(next);
                    try { localStorage.setItem(LEFT_COLUMN_WIDTH_KEY, String(next)); } catch { /* storage unavailable */ }
                  },
                })}
                data-testid="left-column-resize"
                onMouseDown={handleResizeStart}
                className={`absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize ${RESIZE_HANDLE_FOCUS}`}
              />
            )}
          </div>
        )}
      </aside>
    </TooltipProvider>
  );
}
