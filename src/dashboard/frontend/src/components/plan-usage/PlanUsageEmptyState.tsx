/**
 * PlanUsageEmptyState — "Configure usage tracking" (PAN-6055 WI-20, O17).
 *
 * The widget renders this instead of nothing when the snapshot has no
 * provider with usage to show (every active account is not set up, waiting
 * for usage access or unavailable, D-17) and the viewer has not hidden it.
 * Expanded: a row whose hover, focus or click pins a 260 px card that says
 * what the widget is, with **Connect an account** (Settings → Usage) and
 * **Hide** (sets `emptyDismissed`). Rail: one icon button that opens
 * Settings → Usage.
 */
import { BarChart3, EyeOff } from 'lucide-react';
import { useState } from 'react';

import { openSettingsSection } from '../../lib/settingsSection';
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

  if (collapsed) {
    return (
      <div data-testid="plan-usage-widget-rail" className="flex shrink-0 flex-col items-center border-t border-border py-1.5">
        <button
          type="button"
          className="list-row inline-flex h-[30px] w-8 items-center justify-center rounded-md text-muted-foreground"
          title={TITLE}
          aria-label={TITLE}
          onClick={() => openSettingsSection('usage')}
          data-testid="plan-usage-empty-rail"
        >
          <BarChart3 className="h-3.5 w-3.5" aria-hidden />
        </button>
      </div>
    );
  }

  const open = hovered || pinned;
  return (
    <div
      className="relative shrink-0 border-t border-border px-2 py-1.5"
      data-testid="plan-usage-empty"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setHovered(true)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHovered(false); }}
      onKeyDown={(event) => { if (event.key === 'Escape') { setPinned(false); setHovered(false); } }}
    >
      <button
        type="button"
        className="list-row flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left text-xs text-muted-foreground"
        aria-expanded={open}
        onClick={() => setPinned((value) => !value)}
      >
        <BarChart3 className="h-3.5 w-3.5" aria-hidden />
        <span>{TITLE}</span>
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Agent usage limits"
          className="absolute bottom-full left-2 z-[200] mb-1 w-[260px] rounded-lg border border-border bg-popover p-3 text-[12.5px] shadow-lg"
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
      )}
    </div>
  );
}
