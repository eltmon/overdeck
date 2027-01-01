/**
 * LeftColumnFooter — the bottom part of the left menu (PAN-5293 F-D19,
 * PAN-7480 FR-1), always in view: Machines, Bots (PAN-6218: the Bots page, with
 * a one-time "New" hint beside the menu until it is first opened), Settings and
 * Help (Appearance, the colors, shortcuts, version, Rebuild, data age). The theme toggle and search live
 * in the top bar.
 */

import { useRef } from 'react';
import { Bot, Settings } from 'lucide-react';
import { markBotsHintSeen, useBotsHintSeen } from '../bots/botsHint';
import type { Tab } from '../Header';
import { requestSettingsSection } from '../../lib/settingsSection';
import { MachinesNavItem } from '../sidebar/MachinesNavItem';
import { BesideMenu } from './BesideMenu';
import { HelpMenu } from './HelpMenu';
import { MenuButton } from './MenuButton';

export interface LeftColumnFooterProps {
  activeTab: Tab;
  onTabChange: (tab: Tab) => void;
  onOpenUpdater: () => void;
  onOpenShortcuts: () => void;
  /** The menu shows names beside its icons. */
  open: boolean;
}

export function LeftColumnFooter({ activeTab, onTabChange, onOpenUpdater, onOpenShortcuts, open }: LeftColumnFooterProps) {
  const showBotsHint = !useBotsHintSeen() && activeTab !== 'bots';
  const botsRef = useRef<HTMLButtonElement>(null);

  return (
    <nav
      aria-label="Machines, bots, settings and help"
      data-testid="left-column-footer"
      className="flex shrink-0 flex-col gap-0.5 border-t border-border px-1.5 py-2"
    >
      <MachinesNavItem open={open} onOpenSettings={() => onTabChange('settings')} />
      <span className="relative flex shrink-0">
        <MenuButton
          ref={botsRef}
          testId="sidebar-bots"
          label="Bots"
          icon={Bot}
          open={open}
          active={activeTab === 'bots'}
          onClick={() => {
            markBotsHintSeen();
            onTabChange('bots');
          }}
        />
        {showBotsHint && (
          <>
            <span
              aria-hidden
              data-testid="sidebar-bots-ring"
              className="pointer-events-none absolute inset-0 rounded-md ring-2 ring-inset ring-primary/60 motion-safe:animate-ping motion-safe:[animation-iteration-count:3]"
            />
            <BesideMenu anchorRef={botsRef} className="pointer-events-none">
              <p role="note" className="w-56 rounded-md border border-border bg-popover px-2.5 py-2 text-xs text-popover-foreground shadow-md">
                New: Bots. Connect Grok Bot, Hermes and other bots to this machine.
              </p>
            </BesideMenu>
          </>
        )}
      </span>
      <MenuButton
        testId="sidebar-settings-pinned"
        label="Settings"
        icon={Settings}
        open={open}
        active={activeTab === 'settings'}
        onClick={() => onTabChange('settings')}
      />
      <HelpMenu
        open={open}
        onOpenAppearance={() => { requestSettingsSection('appearance'); onTabChange('settings'); }}
        onOpenUpdater={onOpenUpdater}
        onOpenShortcuts={onOpenShortcuts}
        onOpenHome={() => onTabChange('home')}
      />
    </nav>
  );
}
