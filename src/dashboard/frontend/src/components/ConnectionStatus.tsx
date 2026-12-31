import { useEffect, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, RefreshCw } from 'lucide-react';
import { create } from 'zustand';

import { useConnectionPhase, useConnectionState, type ConnectionPhase } from '../lib/connectionState';

/** How long the "Reconnected" confirmation stays up. */
export const RECONNECTED_CONFIRMATION_MS = 2_500;
/**
 * Before the tab's first live bootstrap the phase reads `delayed` for the few
 * milliseconds a healthy bootstrap takes; wait this long before reporting it
 * so a normal page load does not flash the sign.
 */
export const FIRST_LOAD_DELAYED_GRACE_MS = 3_000;

type Degraded = Exclude<ConnectionPhase, 'live'>;
export type ShownConnectionPhase = Degraded | 'reconnected';

export interface ConnectionStatus {
  phase: ShownConnectionPhase;
  /** One or two words for the slot in the top bar. */
  words: string;
  sentence: string;
}

export interface DashboardLifecycleView {
  issueId?: string | null;
  reason?: string | null;
}

export const CONNECTION_WORDS: Record<ShownConnectionPhase, string> = {
  delayed: 'Updates delayed',
  restarting: 'Restarting…',
  unreachable: 'Offline',
  unauthorized: 'Session refused',
  reconnected: 'Reconnected',
};
export const CONNECTION_TEXT: Record<ShownConnectionPhase, string> = {
  unreachable: 'text-destructive',
  unauthorized: 'text-destructive',
  restarting: 'text-warning-foreground',
  delayed: 'text-warning-foreground',
  reconnected: 'text-muted-foreground',
};

/**
 * What the top bar shows now, for its other parts. `TopBarHealth` alone runs
 * `useConnectionStatus` and writes this, so the bar never says two things.
 */
export const useShownConnection = create<{ phase: ShownConnectionPhase | null }>(() => ({ phase: null }));

/** `HH:MM` for the freshness stamp. */
export function formatDataTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function sentenceFor(phase: ShownConnectionPhase, lastLiveAt: number | null, lifecycle: DashboardLifecycleView): string {
  const since = lastLiveAt === null ? null : `showing data from ${formatDataTime(lastLiveAt)}`;
  switch (phase) {
    case 'unreachable':
      return ["Can't reach the Overdeck server", since].filter(Boolean).join(' — ');
    case 'restarting':
      return ['Overdeck server is restarting', since, lifecycle.issueId].filter(Boolean).join(' — ')
        + (lifecycle.reason ? ` (${lifecycle.reason})` : '');
    case 'delayed':
      return ['Live updates are delayed — reconnecting', since].filter(Boolean).join(' · ');
    case 'unauthorized':
      return 'Dashboard session could not be established (HTTP 401) — see docs/DASHBOARD-AUTH.md';
    case 'reconnected':
      return 'Reconnected';
  }
}

export function retryConnection(queryClient: QueryClient): void {
  useConnectionState.getState().requestReconnect();
  void queryClient.refetchQueries({ queryKey: ['backend-health'] });
}

function nextShown(shown: ShownConnectionPhase | null, phase: ConnectionPhase, everLive: boolean): ShownConnectionPhase | null {
  // Confirm recovery only when a degraded state was actually on screen.
  if (phase === 'live') return shown === null ? null : 'reconnected';
  // Before the first live data, wait out the grace, unless an outage is already on screen.
  if (phase === 'delayed' && !everLive) return shown === null ? null : 'delayed';
  return phase;
}

/**
 * What the top bar says about the connection (PAN-4279, PAN-7212), or null while
 * it is live. The last-known UI stays mounted and usable meanwhile. No toast says
 * it too: that would lie over the message box, which says it itself
 * (`chat/ComposerOutageLine.tsx`).
 */
export function useConnectionStatus(lifecycle: DashboardLifecycleView): ConnectionStatus | null {
  const phase = useConnectionPhase();
  const lastLiveAt = useConnectionState((s) => s.lastLiveAt);
  const [seen, setSeen] = useState(phase);
  const [everLive, setEverLive] = useState(phase === 'live');
  const [shown, setShown] = useState(() => nextShown(null, phase, false));
  if (seen !== phase) {
    setSeen(phase);
    if (phase === 'live') setEverLive(true);
    setShown(nextShown(shown, phase, everLive));
  }

  const inGrace = phase === 'delayed' && !everLive && shown === null;
  useEffect(() => {
    if (!inGrace) return;
    const timer = setTimeout(() => setShown('delayed'), FIRST_LOAD_DELAYED_GRACE_MS);
    return () => clearTimeout(timer);
  }, [inGrace]);

  useEffect(() => {
    if (shown !== 'reconnected') return;
    const timer = setTimeout(() => setShown(null), RECONNECTED_CONFIRMATION_MS);
    return () => clearTimeout(timer);
  }, [shown]);

  return shown === null ? null : { phase: shown, words: CONNECTION_WORDS[shown], sentence: sentenceFor(shown, lastLiveAt, lifecycle) };
}

/** The sign that stands in the health dot's place. */
export function ConnectionSign({ phase }: { phase: ShownConnectionPhase }) {
  switch (phase) {
    case 'unreachable':
    case 'unauthorized':
      return <AlertTriangle className="h-4 w-4 text-destructive" aria-hidden="true" />;
    case 'reconnected':
      return <CheckCircle2 className="h-4 w-4 text-muted-foreground" aria-hidden="true" />;
    default:
      return <RefreshCw className="h-4 w-4 text-warning-foreground motion-safe:animate-spin" aria-hidden="true" />;
  }
}

const TONE: Record<ShownConnectionPhase, string> = {
  unreachable: 'badge-bg-destructive badge-border-destructive text-destructive-foreground',
  unauthorized: 'badge-bg-destructive badge-border-destructive text-destructive-foreground',
  restarting: 'badge-bg-warning badge-border-warning text-warning-foreground',
  delayed: 'badge-bg-warning badge-border-warning text-warning-foreground',
  reconnected: 'border-border text-muted-foreground',
};
export const NOTICE_BUTTON = 'shrink-0 rounded-md border border-current px-2.5 py-0.5 text-xs font-medium transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50';

/** The full sentence and its actions, first in the health popover. */
export function ConnectionNotice({ status, onRestartBackend, isRestartBackendPending }: {
  status: ConnectionStatus;
  onRestartBackend: () => void;
  isRestartBackendPending: boolean;
}) {
  const queryClient = useQueryClient();
  const { phase, sentence } = status;
  return (
    <div data-testid="connection-notice" data-phase={phase} className={`mb-3 rounded-md border p-2 text-xs ${TONE[phase]}`}>
      <p className="[overflow-wrap:anywhere]">{sentence}</p>
      {phase !== 'restarting' && phase !== 'reconnected' && (
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" onClick={() => retryConnection(queryClient)} className={NOTICE_BUTTON}>Retry</button>
          {phase === 'unreachable' && (
            <button type="button" onClick={onRestartBackend} disabled={isRestartBackendPending} className={NOTICE_BUTTON}>
              {isRestartBackendPending ? 'Restarting…' : 'Force Restart'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
