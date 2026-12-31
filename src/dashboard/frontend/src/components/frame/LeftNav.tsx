/**
 * LeftNav — the top part of the left menu (PAN-5293 F-D11, PAN-7480 FR-1):
 * Project home, Files (PAN-5448: opens the selected deck's work dock on Files,
 * like Ctrl+Shift+E), Work (PAN-6510: Board, List, Loop and Analytics, with the
 * Needs-you count), Flywheel (with "running" while a run is going), Backlog
 * (PAN-8038, with Order books as one of its parts), Usage (with the tightest plan limit), and More, which holds every other
 * view (MORE_GROUPS): a popup while the menu is narrow, unfolded in place when
 * it shows names. Home (`/`) is the top-bar brand. Experimental views appear
 * only when the setting is on.
 */

import { countNeedsYou } from '@overdeck/contracts';
import { useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, ChevronDown, FolderTree, Gauge, Home, LayoutGrid, ListOrdered, MoreHorizontal } from 'lucide-react';
import type { Tab } from '../Header';
import { fetchExperimentalFeaturesEnabled, isExperimentalTab } from '../../lib/experimentalFeatures';
import { useFlywheelRunning } from '../../lib/flywheelApi';
import { lastNeedsYouCount, needsYouCount, stillReading, useNeedsYouGaps } from '../../lib/needsYouPush';
import { useNeedsYouItems } from '../../lib/selectors/needsYou';
import { isWorkTab, lastWorkTab } from '../../lib/work/workRoute';
import { selectActivePane, usePanesStore } from '../../lib/panesStore';
import { ALL_PROJECTS_KEY } from '../../lib/deckKeys';
import { openBacklogPart } from '../backlog/backlogMapAddress';
import { useWorkDockStore } from '../dock/workDockStore';
import { currentPlatform, formatSpec } from '../../lib/shortcuts/keys';
import { MenuItemButton, MenuOverlay, MenuSurface } from '../shared/ContextMenu';
import { selectPlanUsage, useDashboardStore } from '../../lib/store';
import { visibleProviders } from '../plan-usage/planUsageShared';
import { activeAccount, headline, shownPercent, sortProvidersByTightest, unitWord, USAGE_CRIT_PERCENT } from '../plan-usage/usageFormat';
import { usePlanUsagePrefs } from '../plan-usage/usePlanUsagePrefs';
import { MenuButton } from './MenuButton';
import { MORE_GROUPS } from './navGroups';

export interface LeftNavProps {
  activeTab: Tab;
  selectedProject: string | null;
  onTabChange: (tab: Tab) => void;
  /** Open the selected project's deck on its Home pane. */
  onOpenProjectHome: () => void;
  /** Show the selected project's deck without changing its active pane (the deck door). */
  onOpenProjectDeck: () => void;
  /** The menu shows names beside its icons. */
  open: boolean;
}

/** The headline window of the provider that is closest to its limit. */
function useTightestUsage(): { text: string; state: string; critical: boolean } | null {
  const snapshot = useDashboardStore(selectPlanUsage);
  const [prefs] = usePlanUsagePrefs();
  const provider = snapshot ? sortProvidersByTightest(visibleProviders(snapshot, prefs.hidden))[0] : undefined;
  const top = provider ? headline(activeAccount(provider)) : null;
  if (!top) return null;
  const text = `${shownPercent(top.usedPercent, prefs.unit)}%`;
  return { text, state: `${text} ${unitWord(prefs.unit)}`, critical: top.usedPercent >= USAGE_CRIT_PERCENT };
}

export function LeftNav({ activeTab, selectedProject, onTabChange, onOpenProjectHome, onOpenProjectDeck, open }: LeftNavProps) {
  const flywheelRunning = useFlywheelRunning();
  const needsCount = countNeedsYou(useNeedsYouItems());
  const needsGaps = useNeedsYouGaps();
  const needsReading = stillReading(needsGaps);
  const [lastNeedsCount] = useState(lastNeedsYouCount);
  const usage = useTightestUsage();
  const [moreOpen, setMoreOpen] = useState(false);
  // A popup must not turn into an unfolded group, nor the other way round.
  const [moreForm, setMoreForm] = useState(open);
  if (moreForm !== open) {
    setMoreForm(open);
    setMoreOpen(false);
  }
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
  const moreActive = visibleMoreGroups.some((group) => group.items.some((item) => item.id === activeTab));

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

  // PAN-8038: the entry opens the list. On the Backlog page itself the tab does not change, so the part does.
  const openBacklog = () => {
    if (activeTab === 'backlog') openBacklogPart('list', new URLSearchParams(window.location.search).get('project'));
    else onTabChange('backlog');
  };

  const needsText = needsYouCount(needsCount, needsGaps);
  // PAN-7795: until every source has answered, only the last number, in grey.
  const work = needsReading
    ? { state: 'still reading what needs you', dot: lastNeedsCount === null ? null : 'bg-state-waiting', count: lastNeedsCount }
    : needsCount > 0
      ? { state: `${needsText} ${needsText === 1 ? 'needs' : 'need'} you`, dot: 'bg-state-needs-you', count: needsText }
      : { state: null, dot: null, count: null };
  const pickMore = (id: Tab) => {
    if (!open) setMoreOpen(false);
    onTabChange(id);
  };

  return (
    <nav aria-label="Primary" className="flex shrink-0 flex-col gap-0.5" data-testid="left-nav">
      {singleProject && (
        <>
          <MenuButton testId="left-nav-project-home" label="Project home" icon={Home} open={open} active={homeActive} onClick={onOpenProjectHome} />
          <MenuButton
            testId="left-nav-files"
            label="Files"
            icon={FolderTree}
            open={open}
            active={filesActive}
            onClick={openFiles}
            trailing={<span aria-hidden className="keycap text-[11px]">{formatSpec(platform === 'mac' ? 'Meta+Shift+E' : 'Ctrl+Shift+E', platform)}</span>}
          />
        </>
      )}
      <MenuButton
        testId="sidebar-work"
        label="Work"
        icon={LayoutGrid}
        open={open}
        active={isWorkTab(activeTab)}
        onClick={() => onTabChange(lastWorkTab())}
        state={work.state}
        dot={work.dot}
        trailing={work.count !== null && <span data-testid="sidebar-work-count">{work.count}</span>}
      />
      <MenuButton
        testId="sidebar-flywheel"
        label="Flywheel"
        icon={Activity}
        open={open}
        active={activeTab === 'flywheel'}
        onClick={() => onTabChange('flywheel')}
        state={flywheelRunning ? 'running' : null}
        dot={flywheelRunning ? 'bg-activity' : null}
        trailing={flywheelRunning && <span data-testid="sidebar-flywheel-live">running</span>}
      />
      <MenuButton testId="sidebar-backlog" label="Backlog" icon={ListOrdered} open={open} active={activeTab === 'backlog' || activeTab === 'orders'} onClick={openBacklog} />
      <MenuButton
        testId="sidebar-usage"
        label="Usage"
        icon={Gauge}
        open={open}
        active={activeTab === 'usage'}
        onClick={() => onTabChange('usage')}
        state={usage?.state}
        dot={usage?.critical ? 'bg-warning' : null}
        trailing={usage && <span data-testid="sidebar-usage-percent">{usage.text}</span>}
      />
      <MenuButton
        ref={moreRef}
        testId="left-nav-more"
        label="More"
        icon={MoreHorizontal}
        open={open}
        active={moreActive && !(open && moreOpen)}
        aria-haspopup={open ? undefined : 'menu'}
        aria-expanded={moreOpen}
        onClick={() => setMoreOpen((shown) => !shown)}
        trailing={<ChevronDown aria-hidden className={`h-3.5 w-3.5 ${moreOpen ? 'rotate-180' : ''}`} />}
      />
      {open && moreOpen && (
        <div data-testid="left-nav-more-list">
          {visibleMoreGroups.map((group) => (
            <div key={group.label} role="group" aria-label={group.label} data-testid={`left-nav-group-${group.label}`}>
              <p className="px-3 pt-2.5 pb-0.5 text-[11px] font-medium text-muted-foreground">{group.label}</p>
              {group.items.map(({ id, label, icon }) => (
                <MenuButton key={id} testId={`sidebar-${id}`} label={label} icon={icon} open active={activeTab === id} onClick={() => pickMore(id)} />
              ))}
            </div>
          ))}
        </div>
      )}
      {!open && moreOpen && (
        <>
          <MenuOverlay onClick={() => setMoreOpen(false)} />
          <MenuSurface
            aria-label="More views"
            data-testid="left-nav-more-menu"
            onClose={() => setMoreOpen(false)}
            returnFocusRef={moreRef}
            anchorRef={moreRef}
            anchorSide="right"
            className="fixed z-[1000] w-[220px] max-h-[70vh] overflow-y-auto"
          >
            {visibleMoreGroups.map((group) => (
              <div key={group.label} role="group" aria-label={group.label} data-testid={`left-nav-group-${group.label}`}>
                <p className="eyebrow px-2 pt-2 pb-1">{group.label}</p>
                {group.items.map(({ id, label, icon: Icon }) => (
                  <MenuItemButton key={id} data-testid={`sidebar-${id}`} active={activeTab === id} onClick={() => pickMore(id)}>
                    <Icon aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
                    {label}
                  </MenuItemButton>
                ))}
              </div>
            ))}
          </MenuSurface>
        </>
      )}
    </nav>
  );
}
