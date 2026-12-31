/**
 * PAN-6033 (FR-9, D-4) — the quiet strip: Get set up shrunk to one line at the
 * bottom of Home once every required check passes. It replaces the card's
 * Hide button. Free memory shows here. A missing tmux (PAN-6557), a missing Docker, and a default
 * model whose coding agent is not ready (PAN-6202 FR-8) are named with a
 * Set up button that swaps the strip for the full card in place.
 */
import { useState } from 'react';
import { Check, RefreshCw } from 'lucide-react';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { openSettingsSection } from '../../lib/settingsSection';
import { GetSetUpCard, useGetSetUpReport } from './GetSetUpCard';
import { useAnywhereNeedsSetUp } from './AnywhereSetUpRow';

const S = SIMPLE_STRINGS.setup;

function openAnywhereSettings() {
  openSettingsSection('anywhere');
}

export function SetupStrip({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const { report, valid, dockerMissing, terminalsMissing, defaultAgentNotReady, recheck, isRefreshing } = useGetSetUpReport();
  const anywhereNeedsSetUp = useAnywhereNeedsSetUp();
  const [showCard, setShowCard] = useState(false);

  if (!valid || !report) return null;
  if (showCard) {
    return (
      <div className="mt-10">
        {/* The card's Anywhere row needs a way to Settings; without one it uses the URL door. */}
        <GetSetUpCard onOpenSettings={onOpenSettings ?? openAnywhereSettings} />
      </div>
    );
  }

  const linkClass = 'text-xs font-medium text-primary-ink hover:underline hover:underline-offset-[3px] disabled:opacity-50';
  return (
    <div
      data-testid="home-setup-strip"
      className="mt-10 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border px-0.5 pt-3 text-xs text-muted-foreground"
    >
      <span className="inline-flex items-center gap-1.5">
        <Check className="h-3.5 w-3.5 text-state-done" aria-hidden />
        {S.setUpDone}
      </span>
      {report.memory && (
        <span>{S.memoryPrefix}{report.memory.availableGb} GB</span>
      )}
      {terminalsMissing && (
        <span className="inline-flex items-center gap-2">
          {S.terminalsMissing}
          <button type="button" onClick={() => setShowCard(true)} className={linkClass}>{S.setUp}</button>
        </span>
      )}
      {dockerMissing && (
        <span className="inline-flex items-center gap-2">
          {S.dockerMissing}
          <button type="button" onClick={() => setShowCard(true)} className={linkClass}>{S.setUp}</button>
        </span>
      )}
      {defaultAgentNotReady && (
        <span className="inline-flex items-center gap-2">
          {S.defaultAgentMissing.replace('{name}', defaultAgentNotReady)}
          <button type="button" onClick={() => setShowCard(true)} className={linkClass}>{S.setUp}</button>
        </span>
      )}
      <span className="ml-auto inline-flex items-center gap-4">
        {anywhereNeedsSetUp && (
          <button type="button" onClick={() => openSettingsSection('anywhere')} className={linkClass}>
            {S.setUpAnywhere}
          </button>
        )}
        <button type="button" onClick={() => void recheck()} disabled={isRefreshing} className={`${linkClass} inline-flex items-center gap-1`}>
          <RefreshCw className={`h-3 w-3 ${isRefreshing ? 'animate-spin' : ''}`} aria-hidden />
          {S.recheck}
        </button>
      </span>
    </div>
  );
}
