/**
 * PAN-6033 (FR-9, D-4) — the quiet strip: Get set up shrunk to one line at the
 * bottom of Home once every required check passes. It replaces the card's
 * Hide button. Free memory shows here in Simple (Advanced shows it in the
 * status line). A missing tmux (PAN-6557), a missing Docker, and a default
 * model whose coding agent is not ready (PAN-6202 FR-8) are named with a
 * Set up button that swaps the strip for the full card in place.
 */
import { useState } from 'react';
import { Check, RefreshCw } from 'lucide-react';
import { useUiMode } from '../../lib/simple/uiMode';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { openSettingsSection } from '../../lib/settingsSection';
import { GetSetUpCard, useGetSetUpReport } from './GetSetUpCard';
import { useAnywhereNeedsSetUp } from './AnywhereSetUpRow';

function openAnywhereSettings() {
  openSettingsSection('anywhere');
}

const ADVANCED_STRIP_STRINGS = {
  setUpDone: 'Set up',
  recheck: 'Re-check',
  setUpAnywhere: 'Set up Anywhere',
  dockerMissing: 'Docker is not installed',
  terminalsMissing: 'tmux is not installed',
  defaultAgentMissing: 'Default model needs {name}',
  setUp: 'Set up',
  memoryPrefix: 'Free memory: ',
};

export function SetupStrip({ showMemory, onOpenSettings }: { showMemory: boolean; onOpenSettings?: () => void }) {
  const mode = useUiMode((state) => state.mode);
  const strings = mode === 'simple' ? SIMPLE_STRINGS.setup : ADVANCED_STRIP_STRINGS;
  const { report, valid, dockerMissing, terminalsMissing, defaultAgentNotReady, recheck, isRefreshing } = useGetSetUpReport();
  const anywhereNeedsSetUp = useAnywhereNeedsSetUp();
  const [showCard, setShowCard] = useState(false);

  if (!valid || !report) return null;
  if (showCard) {
    return (
      <div className="mt-10">
        {/* The card's Anywhere row needs a way to Settings; Simple passes none, so fall back to the URL door. */}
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
        {strings.setUpDone}
      </span>
      {showMemory && report.memory && (
        <span>{strings.memoryPrefix}{report.memory.availableGb} GB</span>
      )}
      {terminalsMissing && (
        <span className="inline-flex items-center gap-2">
          {strings.terminalsMissing}
          <button type="button" onClick={() => setShowCard(true)} className={linkClass}>{strings.setUp}</button>
        </span>
      )}
      {dockerMissing && (
        <span className="inline-flex items-center gap-2">
          {strings.dockerMissing}
          <button type="button" onClick={() => setShowCard(true)} className={linkClass}>{strings.setUp}</button>
        </span>
      )}
      {defaultAgentNotReady && (
        <span className="inline-flex items-center gap-2">
          {strings.defaultAgentMissing.replace('{name}', defaultAgentNotReady)}
          <button type="button" onClick={() => setShowCard(true)} className={linkClass}>{strings.setUp}</button>
        </span>
      )}
      <span className="ml-auto inline-flex items-center gap-4">
        {anywhereNeedsSetUp && (
          <button type="button" onClick={() => openSettingsSection('anywhere')} className={linkClass}>
            {strings.setUpAnywhere}
          </button>
        )}
        <button type="button" onClick={() => void recheck()} disabled={isRefreshing} className={`${linkClass} inline-flex items-center gap-1`}>
          <RefreshCw className={`h-3 w-3 ${isRefreshing ? 'animate-spin' : ''}`} aria-hidden />
          {strings.recheck}
        </button>
      </span>
    </div>
  );
}
