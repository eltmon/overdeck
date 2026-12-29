/**
 * The sequencer pass of one project: its progress, starting one, and deleting
 * the ranking. Moved out of the page (PAN-6396). The status read keeps its
 * interval. When a pass ends, and shortly after a start or delete request, the
 * hook marks the ranking as old: an open page reads it then, a closed page on
 * the next visit. A delayed `refetch` would still read after the page is closed
 * (PAN-7920).
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';

export type SpawnPass = 'creation' | 'incremental' | 'review';

interface SequencerStatus {
  running: boolean;
  total: number;
  processed: number;
  startedAt: string | null;
  failure?: { reason: string; at: string } | null;
}

export interface SequencerPass {
  status: SequencerStatus | undefined;
  running: boolean;
  elapsedSeconds: number;
  /** A start or delete request is on its way. */
  busy: boolean;
  error: string | null;
  dismissError: () => void;
  start: (pass: SpawnPass) => Promise<void>;
  clear: () => Promise<void>;
}

async function post(path: string, body: unknown): Promise<void> {
  const res = await fetch(path, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });
  if (res.ok) return;
  let message = `Request failed (HTTP ${res.status})`;
  try {
    const answer = await res.json() as { error?: unknown };
    if (answer?.error) message = String(answer.error);
  } catch { /* the status says enough */ }
  throw new Error(message);
}

/** The short key covers the ranking with and without a project. Only a query on screen sends a request. */
function markRankingOld(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ['backlog-sequence'] });
}

export function useSequencerPass(project: string | null): SequencerPass {
  const queryClient = useQueryClient();
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  const target = project ? { project } : {};
  const { data: status } = useQuery<SequencerStatus>({
    queryKey: ['sequencer-status', project],
    queryFn: async () => {
      const res = await fetch(`/api/backlog/sequencer-status${query}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json() as Promise<SequencerStatus>;
    },
    refetchInterval: 3000,
  });
  const running = status?.running ?? false;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) markRankingOld(queryClient);
    wasRunning.current = running;
  }, [running, queryClient]);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (path: string, body: unknown, settleMs: number) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    await post(path, body).then(
      () => { setTimeout(() => markRankingOld(queryClient), settleMs); },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
    setBusy(false);
  };

  return {
    status,
    running,
    elapsedSeconds: status?.startedAt ? Math.max(0, Math.floor((now - new Date(status.startedAt).getTime()) / 1000)) : 0,
    busy,
    error,
    dismissError: () => setError(null),
    start: (pass) => run('/api/backlog/sequence/regenerate', { pass, ...target }, 2000),
    clear: () => run('/api/backlog/sequence/clear', target, 500),
  };
}
