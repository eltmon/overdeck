/**
 * LeftMenu — the bar at the far left (PAN-7480 FR-1): 52 px of icons, or 204 px
 * with names, remembered per viewer. Top to bottom: `head` (the project mark and
 * New, only while the lists are folded away), the names button, LeftNav, which
 * scrolls in a short window, then plan usage and LeftColumnFooter, which always
 * stay in view.
 *
 * In the drawer of a narrow window (D-12) the names lie over the list instead of
 * pushing it, are not remembered, and close on a choice or with Escape, before
 * the drawer does.
 */

import { useRef, useState, type ReactNode } from 'react';
import { PanelLeft } from 'lucide-react';
import type { Tab } from '../Header';
import { PlanUsageWidget } from '../plan-usage/PlanUsageWidget';
import { LeftColumnFooter } from './LeftColumnFooter';
import { LeftNav, type LeftNavProps } from './LeftNav';
import { MenuButton } from './MenuButton';
import { LEFT_MENU_OPEN_KEY, LEFT_MENU_OPEN_WIDTH, LEFT_MENU_WIDTH, readLeftMenuOpen } from './sidePanelFit';
import { useOverlayPanel } from './useOverlayPanel';

export interface LeftMenuProps extends Omit<LeftNavProps, 'open'> {
  onOpenUpdater: () => void;
  onOpenShortcuts: () => void;
  /** The left column is the narrow-window drawer. */
  drawer: boolean;
  drawerOpen: boolean;
  head?: (open: boolean) => ReactNode;
}

export function LeftMenu({
  activeTab, selectedProject, onTabChange, onOpenProjectHome, onOpenProjectDeck, onOpenUpdater, onOpenShortcuts, drawer, drawerOpen, head,
}: LeftMenuProps) {
  const [savedOpen, setSavedOpen] = useState(readLeftMenuOpen);
  const [overList, setOverList] = useState(false);
  if (overList && !(drawer && drawerOpen)) setOverList(false);
  const open = drawer ? overList : savedOpen;
  const menuRef = useRef<HTMLDivElement>(null);
  useOverlayPanel({ panelRef: menuRef, active: drawer && overList, level: 2, onClose: () => setOverList(false) });

  const toggle = () => {
    if (drawer) {
      setOverList(!overList);
      return;
    }
    setSavedOpen(!savedOpen);
    try { localStorage.setItem(LEFT_MENU_OPEN_KEY, String(!savedOpen)); } catch { /* storage unavailable */ }
  };
  const choose = (action: () => void) => () => {
    setOverList(false);
    action();
  };
  const pickTab = (tab: Tab) => choose(() => onTabChange(tab))();

  return (
    <div className="relative h-full shrink-0" style={{ width: drawer ? LEFT_MENU_WIDTH : open ? LEFT_MENU_OPEN_WIDTH : LEFT_MENU_WIDTH }}>
      <div
        ref={menuRef}
        data-testid="left-menu"
        data-open={open ? 'true' : undefined}
        tabIndex={drawer ? -1 : undefined}
        style={{ width: open ? LEFT_MENU_OPEN_WIDTH : LEFT_MENU_WIDTH }}
        className={`absolute inset-y-0 left-0 flex flex-col overflow-hidden border-r border-border bg-card outline-none ${drawer && open ? 'z-20 shadow-overlay' : ''}`}
      >
        <div data-testid="left-menu-top" className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overflow-x-hidden px-1.5 py-2 [scrollbar-width:none]">
          {head?.(open)}
          <MenuButton testId="left-menu-toggle" label={open ? 'Hide names' : 'Show names'} icon={PanelLeft} open={open} aria-expanded={open} onClick={toggle} />
          <LeftNav
            activeTab={activeTab}
            selectedProject={selectedProject}
            onTabChange={pickTab}
            onOpenProjectHome={choose(onOpenProjectHome)}
            onOpenProjectDeck={choose(onOpenProjectDeck)}
            open={open}
          />
        </div>
        <PlanUsageWidget collapsed={!open} drawer={drawer} />
        <LeftColumnFooter
          activeTab={activeTab}
          onTabChange={pickTab}
          onOpenUpdater={choose(onOpenUpdater)}
          onOpenShortcuts={choose(onOpenShortcuts)}
          open={open}
        />
      </div>
    </div>
  );
}
