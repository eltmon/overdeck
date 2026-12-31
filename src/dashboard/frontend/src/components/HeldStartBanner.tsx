import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { NO_NETWORK_REASON, type NetworkStatus, type ResumeHeldResult } from '@overdeck/contracts';
import { PauseCircle } from 'lucide-react';
import { toast } from 'sonner';

import { NETWORK_STATUS_QUERY_KEY, useNetworkStatus } from '../lib/networkStatus';
import { dashboardMutationJsonHeaders } from '../lib/wsTransport';

const LIST_ID = 'held-start-items';
const BUTTON = 'h-[26px] shrink-0 rounded-md border px-[10px] text-[11px] font-medium text-warning-foreground disabled:opacity-50';

const things = (count: number): string => (count === 1 ? '1 thing' : `${count} things`);

/** Null when the server says nothing is held any more. */
async function resumeHeld(): Promise<ResumeHeldResult | null> {
  const response = await fetch('/api/network/resume-held', { method: 'POST', headers: await dashboardMutationJsonHeaders() });
  const body = (await response.json().catch(() => ({}))) as ResumeHeldResult & { error?: string; code?: string };
  if (response.status === 409 && body.code === 'nothing-held') return null;
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body;
}

/**
 * HeldStartBanner (PAN-7396 FR-9): Overdeck started in low-data mode, so it did
 * not resume agents or rebuild stacks by itself. Says what waits, with one
 * button that starts all of it. It stays after the link is normal again,
 * because only the operator resumes it. After a start without a network, the
 * server resumes it when a normal connection appears. Below 640 px it has a row
 * of its own (PAN-7408).
 */
export function HeldStartBanner() {
  const queryClient = useQueryClient();
  const held = useNetworkStatus()?.held;
  const [open, setOpen] = useState(false);
  const resume = useMutation({
    mutationFn: resumeHeld,
    // Not sent twice by itself: the first request may have worked.
    retry: false,
    onSuccess: async (result) => {
      // An answer read before the click must not bring the notice back.
      await queryClient.cancelQueries({ queryKey: NETWORK_STATUS_QUERY_KEY });
      queryClient.setQueryData<NetworkStatus>(NETWORK_STATUS_QUERY_KEY, (status) => status && { ...status, held: null });
      void queryClient.invalidateQueries({ queryKey: ['setup-installs'] }); // PAN-8103: a held download now shows its line
      if (result) toast.success(`Resuming ${things(result.items.length)}`);
      else toast.info('Nothing was waiting any more');
    },
    onError: (error: Error) => toast.error(`Could not resume: ${error.message}`),
  });
  if (!held || held.items.length === 0) return null;

  return (
    <div data-testid="held-start-banner" className="min-w-[22rem] flex-1 max-sm:min-w-full badge-bg-warning px-4 py-1.5 text-xs text-warning-foreground">
      <div className="flex items-center gap-2">
        <PauseCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <p className="min-w-0 flex-1">
          <span className="font-medium">{held.reason === NO_NETWORK_REASON ? 'Started without a network' : `Started in low-data mode (${held.reason})`}</span>
          {`: ${things(held.items.length)} did not start by ${held.items.length === 1 ? 'itself' : 'themselves'}.`}
          {held.reason === NO_NETWORK_REASON && ' That happens when a normal connection is there.'}
        </p>
        <button type="button" aria-expanded={open} aria-controls={LIST_ID} onClick={() => setOpen(!open)} className={`${BUTTON} border-transparent hover:border-warning`}>
          {open ? 'Hide' : 'Show'}
        </button>
        <button
          type="button"
          title="Starts everything that waits. This uses the network."
          disabled={resume.isPending}
          onClick={() => resume.mutate()}
          className={`${BUTTON} badge-bg-warning badge-border-warning hover:border-warning`}
        >
          {resume.isPending ? 'Resuming…' : 'Resume now'}
        </button>
      </div>
      {open && (
        <ul id={LIST_ID} className="mt-1 max-h-40 space-y-0.5 overflow-y-auto pl-[22px]">
          {held.items.map(({ kind, id, label }) => <li key={`${kind}:${id}`}>{label}</li>)}
        </ul>
      )}
    </div>
  );
}
