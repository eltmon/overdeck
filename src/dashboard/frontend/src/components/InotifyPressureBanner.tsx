import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';

import { useSystemHealth } from '../hooks/useSystemHealth';
import { dashboardMutationJsonHeaders } from '../lib/wsTransport';
import { useSetupTerminals } from './home/useSetupTerminals';

/** Mirrors RaiseWatchLimitResult in `src/lib/system-health/watch-limit.ts`. */
type RaiseResult =
  | { status: 'done'; limit: number; persisted: boolean }
  | { status: 'cancelled' | 'failed'; message: string }
  | { status: 'terminal' };

async function raiseLimit(): Promise<RaiseResult> {
  const res = await fetch('/api/prereqs/file-watchers', { method: 'POST', headers: await dashboardMutationJsonHeaders() });
  const body = (await res.json().catch(() => ({}))) as RaiseResult & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

/**
 * Compact system-notices-row member (PAN-3063) shown when the host's
 * per-user inotify file-watcher budget crosses the warning/critical band.
 * Exhaustion makes any new file-watching process (Vite dev servers, test
 * watchers) die with ENOSPC while everything else looks healthy, so the
 * banner carries the numbers and a button that raises the limit (PAN-8471).
 */
export function InotifyPressureBanner() {
  const { data } = useSystemHealth();
  const queryClient = useQueryClient();
  const terminals = useSetupTerminals();
  const raise = useMutation({
    mutationFn: raiseLimit,
    onSuccess: (result) => {
      if (result.status === 'terminal') terminals.open('file-watchers', 'Raise the file-watcher limit');
      if (result.status === 'done') void queryClient.invalidateQueries({ queryKey: ['system-health'] });
    },
  });

  // It stays until the person closes it, because the warning itself goes away with the next scan.
  if (raise.data?.status === 'done') {
    return (
      <div className="bg-success/10 flex flex-1 items-center gap-2 px-4 py-1.5" data-testid="inotify-pressure-banner">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-success-foreground" />
        <p role="status" className="flex-1 text-xs text-success-foreground">
          The limit is now {raise.data.limit.toLocaleString('en-US')}.
          {raise.data.persisted ? '' : ' It goes back at the next restart, because another file sets it.'}
        </p>
        <button
          type="button"
          onClick={() => raise.reset()}
          className="h-[26px] shrink-0 rounded-sm bg-success/20 px-[10px] text-[11px] font-medium text-success-foreground hover:bg-success/30"
        >
          Close
        </button>
      </div>
    );
  }

  const pressureReason = data?.host.reasons.find(
    (entry) => entry.code.startsWith('host.linux.inotify_watches.'),
  );
  if (!data || !pressureReason) return null;

  const critical = pressureReason.code === 'host.linux.inotify_watches.critical';
  const used = data.host.metrics.inotifyWatchesUsed;
  const max = data.host.metrics.inotifyWatchesMax;
  const usage = used != null && max != null
    ? `${used.toLocaleString()} of ${max.toLocaleString()} file watchers in use`
    : 'file-watcher usage is near the limit';
  const percent = pressureReason.observed != null ? ` (${Math.round(pressureReason.observed)}%)` : '';

  const inTerminal = raise.data?.status === 'terminal' ? 'Enter your password in the window that opened.' : null;
  const message = raise.error?.message
    ?? (raise.data && 'message' in raise.data ? raise.data.message : terminals.errors['file-watchers'] ?? inTerminal);

  return (
    <div
      className={`${critical ? 'bg-destructive/10' : 'bg-warning/10'} flex flex-1 items-center gap-2 px-4 py-1.5`}
      data-testid="inotify-pressure-banner"
    >
      <AlertTriangle className={`w-3.5 h-3.5 shrink-0 ${critical ? 'text-destructive' : 'text-warning-foreground'}`} />
      <p
        className={`flex-1 truncate text-xs ${critical ? 'text-destructive' : 'text-warning-foreground'}`}
        title={`inotify watches are a per-user kernel budget shared by every process and container on this host. When it is exhausted, new file-watching dev servers fail to start with ENOSPC. ${usage}${percent}.`}
      >
        <span className="font-medium">
          {critical ? 'File watchers exhausted' : 'File watchers running low'}
        </span>
        {' — '}{usage}{percent}; new dev servers {critical ? 'will' : 'may'} fail with ENOSPC
      </p>
      {message && !raise.isPending && (
        <p role="status" className={`text-xs ${critical ? 'text-destructive' : 'text-warning-foreground'}`}>{message}</p>
      )}
      <button
        type="button"
        onClick={() => raise.mutate()}
        disabled={raise.isPending}
        title="Your computer asks for your password"
        className={`h-[26px] shrink-0 rounded-sm px-[10px] text-[11px] font-medium disabled:opacity-60 ${
          critical
            ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90'
            : 'bg-warning/20 text-warning-foreground hover:bg-warning/30'
        }`}
      >
        {raise.isPending ? 'Waiting for your password…' : 'Raise the limit'}
      </button>
    </div>
  );
}
