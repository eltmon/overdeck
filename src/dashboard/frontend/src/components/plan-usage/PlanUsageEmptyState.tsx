/**
 * PlanUsageEmptyState — "Configure usage tracking" (PAN-6055 WI-20, O17).
 *
 * The widget renders this instead of nothing when the snapshot has no
 * provider with usage to show (every active account is not set up, waiting
 * for usage access or unavailable, D-17) and the viewer has not hidden it.
 * One row, or one icon while the menu is narrow: hover and focus show, and a
 * click pins, a 260 px card beside the menu that says what the widget is, with
 * **Connect an account** (Settings → Usage) and **Hide** (sets `emptyDismissed`).
 */
import { BarChart3, EyeOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { openSettingsSection } from '../../lib/settingsSection';
import { BesideMenu } from '../frame/BesideMenu';
import { Button } from '../primitives/Button';
import { PlanUsageLogo } from './planUsageShared';
import { usePlanUsagePrefs } from './usePlanUsagePrefs';

const SUPPORTED: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'claude', name: 'Claude' },
  { id: 'codex', name: 'Codex' },
  { id: 'kimi', name: 'Kimi Code' },
  { id: 'grok', name: 'Grok' },
  { id: 'opencode-go', name: 'OpenCode Go' },
];

const TITLE = 'Configure usage tracking';

export function PlanUsageEmptyState({ collapsed }: { collapsed: boolean }) {
  const [, setPrefs] = usePlanUsagePrefs();
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);

  const rowRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const open = hovered || pinned;

  // The card is portaled to the end of the page, out of the Tab order of the menu.
  useEffect(() => {
    if (pinned) cardRef.current?.querySelector('button')?.focus();
  }, [pinned]);

  return (
    <div
      ref={rowRef}
      className={`relative shrink-0 border-t border-border py-1.5 ${collapsed ? 'flex justify-center' : 'px-2'}`}
      data-testid="plan-usage-empty"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setHovered(true)}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (!rowRef.current?.contains(next) && !cardRef.current?.contains(next)) setHovered(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.preventDefault();
        triggerRef.current?.focus(); // first: the focus itself shows the card
        setPinned(false);
        setHovered(false);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`list-row flex items-center rounded-md text-xs text-muted-foreground ${collapsed ? 'h-[30px] w-8 justify-center' : 'w-full gap-1.5 px-1 py-1 text-left'}`}
        aria-label={collapsed ? TITLE : undefined}
        aria-expanded={open}
        onClick={() => setPinned((value) => !value)}
      >
        <BarChart3 className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {!collapsed && <span>{TITLE}</span>}
      </button>
      {open && (
        <BesideMenu anchorRef={rowRef}>
          <div
            ref={cardRef}
            role="dialog"
            aria-label="Agent usage limits"
            className="w-[260px] rounded-lg border border-border bg-popover p-3 text-[12.5px] shadow-lg"
          >
            <div className="mb-1 text-[13px] font-medium text-foreground">Agent usage limits</div>
            <p className="mb-2 text-muted-foreground">Connect your AI provider accounts to see their usage in real time.</p>
            <div className="mb-2.5 flex items-center gap-1.5">
              <span className="text-muted-foreground">Supports:</span>
              {SUPPORTED.map((entry) => <PlanUsageLogo key={entry.id} providerId={entry.id} name={entry.name} size={14} />)}
            </div>
            <div className="flex items-center gap-2">
              <Button variant="primary" size="sm" onClick={() => openSettingsSection('usage')}>Connect an account</Button>
              <Button variant="ghost" size="sm" title="Hide from sidebar" onClick={() => setPrefs({ emptyDismissed: true })}>
                <EyeOff className="mr-1 h-3.5 w-3.5" aria-hidden />
                Hide
              </Button>
            </div>
          </div>
        </BesideMenu>
      )}
    </div>
  );
}
