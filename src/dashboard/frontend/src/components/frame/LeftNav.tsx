/**
 * LeftNav — the left column's navigation (PAN-5293 F-D11): Project home,
 * Files (PAN-5448: opens the selected deck's work dock on Files, like
 * Ctrl+Shift+E), Work (PAN-6510: Board, List, Loop and Analytics, with the Needs-you count), Flywheel (with "running" while a run is going), Order
 * books, and a More ▾ menu holding every other view (MORE_GROUPS). Home
 * (`/`) is the top-bar brand. Experimental views appear only when the
 * setting is on.
 */

import { countNeedsYou } from '@overdeck/contracts';
import { forwardRef, useMemo, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, BookOpen, FolderTree, Gauge, Home, LayoutGrid, MoreHorizontal, type LucideIcon } from 'lucide-react';
import type { Tab } from '../Header';
import { fetchExperimentalFeaturesEnabled, isExperimentalTab } from '../../lib/experimentalFeatures';
import { useFlywheelRunning } from '../../lib/flywheelApi';
import { needsYouCount, useNeedsYouGaps } from '../../lib/needsYouPush';
import { useNeedsYouItems } from '../../lib/selectors/needsYou';
import { isWorkTab, lastWorkTab } from '../../lib/work/workRoute';
import { selectActivePane, usePanesStore } from '../../lib/panesStore';
import { ALL_PROJECTS_KEY } from '../../lib/deckKeys';
import { useWorkDockStore } from '../dock/workDockStore';
import { currentPlatform, formatSpec } from '../../lib/shortcuts/keys';
import { MenuItemButton, MenuOverlay, MenuSurface } from '../shared/ContextMenu';
import { MORE_GROUPS } from './navGroups';

export interface LeftNavProps {
  activeTab: Tab;
  selectedProject: string | null;
  onTabChange: (tab: Tab) => void;
  /** Open the selected project's deck on its Home pane. */
  onOpenProjectHome: () => void;
  /** Show the selected project's deck without changing its active pane (the deck door). */
  onOpenProjectDeck: () => void;
  /** The collapsed column shows icons only. */
  collapsed: boolean;
}

interface NavButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> {
  testId: string;
  label: string;
  icon: LucideIcon;
  active: boolean;
  collapsed: boolean;
  onClick: () => void;
  trailing?: ReactNode;
}

const NavButton = forwardRef<HTMLButtonElement, NavButtonProps>(function NavButton(
  { testId, label, icon: Icon, active, collapsed, onClick, trailing, ...rest },
  ref,
) {
  return (
    <button
      {...rest}
      ref={ref}
      type="button"
      data-testid={testId}
      title={collapsed ? label : undefined}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      className={`list-row flex w-full items-center gap-2.5 rounded-md text-sm font-medium ${collapsed ? 'justify-center py-2' : 'px-2 py-1.5'} ${active ? 'selected-row' : 'text-body-foreground'}`}
    >
      <Icon aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
      {!collapsed && <span className="truncate">{label}</span>}
      {!collapsed && trailing}
    </button>
  );
});

export function LeftNav({ activeTab, selectedProject, onTabChange, onOpenProjectHome, onOpenProjectDeck, collapsed }: LeftNavProps) {
  const flywheelRunning = useFlywheelRunning();
  const needsCount = countNeedsYou(useNeedsYouItems());
  const needsGaps = useNeedsYouGaps();
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const { data: experimentalFeaturesEnabled = false } = useQuery({
    queryKey: ['settings', 'experimental-features'],
    queryFn: fetchExperimentalFeaturesEnabled,
    staleTime: 30_000,
  });
  const visibleMoreGroups = useMemo(
    () => MORE_GROUPS
      .map((group) => ({
        ...group,
        items: group.items.filter((item) => experimentalFeaturesEnabled || !isExperimentalTab(item.id)),
      }))
      .filter((group) => group.items.length > 0),
    [experimentalFeaturesEnabled],
  );
  const activePane = usePanesStore(selectActivePane(selectedProject ?? ''));
  const homeActive = activeTab === 'command-deck' && (activePane === null || activePane.paneType === 'home');
  const moreActive = activeTab !== 'settings'
    && visibleMoreGroups.some((group) => group.items.some((item) => item.id === activeTab));

  const singleProject = selectedProject && selectedProject !== ALL_PROJECTS_KEY ? selectedProject : null;
  const filesShown = useWorkDockStore((s) => {
    const dock = singleProject ? s.byDeck[singleProject] : undefined;
    return dock?.open === true && dock.tab === 'files';
  });
  const filesActive = activeTab === 'command-deck' && filesShown;
  const platform = currentPlatform();
  const openFiles = () => {
    if (!singleProject) return;
    const dock = useWorkDockStore.getState();
    if (activeTab === 'command-deck') {
      dock.toggleTab(singleProject, 'files');
      return;
    }
    dock.openDock(singleProject, { tab: 'files' });
    onOpenProjectDeck();
  };

  return (
    <nav aria-label="Primary" className="flex flex-col gap-0.5" data-testid="left-nav">
      {singleProject && (
        <>
          <NavButton
            testId="left-nav-project-home"
            label="Project home"
            icon={Home}
            active={homeActive}
            collapsed={collapsed}
            onClick={onOpenProjectHome}
          />
          <NavButton
            testId="left-nav-files"
            label="Files"
            icon={FolderTree}
            active={filesActive}
            collapsed={collapsed}
            onClick={openFiles}
            trailing={
              <span aria-hidden className="keycap ml-auto text-[11px] text-muted-foreground">
                {formatSpec(platform === 'mac' ? 'Meta+Shift+E' : 'Ctrl+Shift+E', platform)}
              </span>
            }
          />
        </>
      )}
      <NavButton
        testId="sidebar-work"
        label="Work"
        icon={LayoutGrid}
        active={isWorkTab(activeTab)}
        collapsed={collapsed}
        onClick={() => onTabChange(lastWorkTab())}
        trailing={needsCount > 0 ? (
          <span className="ml-auto inline-flex items-center gap-1.5 text-[11px] tabular-nums text-muted-foreground" data-testid="sidebar-work-count">
            <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-state-needs-you" />
            {needsYouCount(needsCount, needsGaps)}
          </span>
        ) : undefined}
      />
      <NavButton
        testId="sidebar-flywheel"
        label="Flywheel"
        icon={Activity}
        active={activeTab === 'flywheel'}
        collapsed={collapsed}
        onClick={() => onTabChange('flywheel')}
        trailing={flywheelRunning
          ? <span className="ml-auto text-[11px] text-muted-foreground" data-testid="sidebar-flywheel-live">running</span>
          : undefined}
      />
      <NavButton
        testId="sidebar-orders"
        label="Order books"
        icon={BookOpen}
        active={activeTab === 'orders'}
        collapsed={collapsed}
        onClick={() => onTabChange('orders')}
      />
      <NavButton
        testId="sidebar-usage"
        label="Usage"
        icon={Gauge}
        active={activeTab === 'usage'}
        collapsed={collapsed}
        onClick={() => onTabChange('usage')}
      />
      <div className="relative">
        <NavButton
          ref={moreRef}
          testId="left-nav-more"
          label="More"
          icon={MoreHorizontal}
          active={moreActive}
          collapsed={collapsed}
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen((open) => !open)}
          trailing={<span aria-hidden className="ml-auto text-[11px] text-muted-foreground">▾</span>}
        />
        {moreOpen && (
          <>
            <MenuOverlay onClick={() => setMoreOpen(false)} />
            <MenuSurface
              aria-label="More views"
              data-testid="left-nav-more-menu"
              onClose={() => setMoreOpen(false)}
              returnFocusRef={moreRef}
              anchorRef={moreRef}
              anchorSide={collapsed ? 'right' : 'bottom-start'}
              className="fixed z-[1000] w-[220px] max-h-[70vh] overflow-y-auto"
            >
              {visibleMoreGroups.map((group) => (
                <div key={group.label} role="group" aria-label={group.label} data-testid={`left-nav-group-${group.label}`}>
                  <p className="eyebrow px-2 pt-2 pb-1">{group.label}</p>
                  {group.items.map(({ id, label, icon: Icon }) => (
                    <MenuItemButton
                      key={id}
                      data-testid={`sidebar-${id}`}
                      active={activeTab === id}
                      onClick={() => { setMoreOpen(false); onTabChange(id); }}
                    >
                      <Icon aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
                      {label}
                    </MenuItemButton>
                  ))}
                </div>
              ))}
            </MenuSurface>
          </>
        )}
      </div>
    </nav>
  );
}
