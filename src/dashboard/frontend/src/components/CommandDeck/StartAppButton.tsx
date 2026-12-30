import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

type WakeOutcome = { ok: true; started: string[] } | { ok: false; error: string };

/**
 * POSTs the wake route and never rejects. Kept outside the component: the React
 * Compiler cannot compile a try/finally inside one (reactCompilerCoverage).
 */
async function postWorkspaceWake(issueId: string): Promise<WakeOutcome> {
  try {
    const response = await fetch(`/api/workspaces/${encodeURIComponent(issueId)}/wake`, {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: '{}',
    });
    const body = await response.json().catch(() => ({})) as { error?: unknown; started?: unknown };
    if (!response.ok) {
      return { ok: false, error: typeof body.error === 'string' ? body.error : `Starting ${issueId} failed (${response.status})` };
    }
    const started = Array.isArray(body.started) ? body.started.filter((name): name is string => typeof name === 'string') : [];
    return { ok: true, started };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : `Starting ${issueId} failed` };
  }
}

/** PAN-5649: opens the app tab first (inside the click, so it is not a blocked popup), then wakes the stack. */
export function useStartApp(issueId: string, frontendUrl: string | undefined): { pending: boolean; start: () => void } {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);

  const start = () => {
    window.open(frontendUrl, '_blank', 'noopener,noreferrer');
    setPending(true);
    void postWorkspaceWake(issueId).then((outcome) => {
      setPending(false);
      if (outcome.ok) {
        toast.success(outcome.started.length > 0 ? `Started ${outcome.started.join(', ')}` : `${issueId} app is already running`);
        void queryClient.invalidateQueries({ queryKey: ['workspace', issueId] });
      } else {
        toast.error(outcome.error);
      }
    });
  };

  return { pending, start };
}

/** Stands in the place of the app link while the app is stopped; the app's wake page waits for it. */
export function StartAppButton({ issueId, frontendUrl, pending, disabled, onStart }: {
  issueId: string;
  frontendUrl: string;
  pending: boolean;
  disabled: boolean;
  onStart: () => void;
}) {
  return (
    <button
      type="button"
      data-testid="uat-panel-start-app"
      title={`Start ${issueId}'s stopped app containers and open ${frontendUrl}`}
      disabled={disabled}
      onClick={onStart}
      className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] border badge-border-info badge-bg-info px-3 py-2 text-left text-[13px] font-medium text-info-foreground transition-colors hover:border-info disabled:cursor-not-allowed disabled:opacity-60"
    >
      {pending ? 'Starting the app…' : 'Start and open the app'}
      {pending
        ? <Loader2 aria-hidden className="ml-auto h-3.5 w-3.5 shrink-0 animate-spin" />
        : <ExternalLink aria-hidden className="ml-auto h-3.5 w-3.5 shrink-0" />}
    </button>
  );
}
