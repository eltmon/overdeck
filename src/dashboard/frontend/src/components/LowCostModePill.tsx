import { useQuery } from '@tanstack/react-query';
import { Gauge, AlertCircle } from 'lucide-react';
import { requestSettingsSection } from '../lib/settingsSection';

/**
 * Low-cost mode pill (PAN-1600).
 *
 * Lives in the always-rendered app bar (not the cloister status bar, which
 * hides itself when its status fetch fails) so the "background AI is off"
 * notification is always visible while low-cost mode is on. Clicking it opens
 * Settings and scrolls to the Background AI section.
 *
 * The exclamation is muted gray, not red: low-cost mode is a deliberately
 * available choice, not an error — but background AI (especially durable
 * memory) is valuable, so we gently flag that it's a less-than-ideal state.
 */

interface LowCostSettings {
  background_ai?: { cheap_mode?: boolean };
}

async function fetchBackgroundAiCheapMode(): Promise<LowCostSettings> {
  const res = await fetch('/api/settings');
  if (!res.ok) throw new Error('settings fetch failed');
  return res.json();
}

export function LowCostModePill({ onOpenSettings, variant = 'pill' }: {
  onOpenSettings?: () => void;
  /** `section` is the copy in the health menu (PAN-8332): it has room, so it always says the words. */
  variant?: 'pill' | 'section';
}) {
  const { data } = useQuery({
    queryKey: ['settings'],
    queryFn: fetchBackgroundAiCheapMode,
    retry: false,
  });

  if (data?.background_ai?.cheap_mode !== true) return null;

  return (
    <button
      type="button"
      data-testid="low-cost-mode-pill"
      aria-label="Low-cost mode"
      onClick={() => {
        requestSettingsSection('background-ai');
        onOpenSettings?.();
      }}
      title="Background AI (titles, memory, enrichment, narration) is off to save cost. Memory in particular is one of Overdeck's most valuable features — click to choose what runs."
      className="chrome-control inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      <Gauge className="h-3.5 w-3.5" aria-hidden="true" />
      {/* PAN-6977: low-cost mode is on by default, so below 1280 px the pill keeps only its icons and the top bar crumb keeps its room.
          PAN-8327: beside the network notice it does so below 1760 px, so that the version keeps its place. */}
      <span className={variant === 'pill' ? 'max-xl:hidden group-has-[[data-testid=network-status-chip]]/topbar:max-[1759px]:hidden group-data-[out~=chip-words]/topbar:hidden' : undefined}>Low-cost mode</span>
      <AlertCircle className="h-3.5 w-3.5 text-muted-foreground/70" aria-hidden="true" />
    </button>
  );
}
