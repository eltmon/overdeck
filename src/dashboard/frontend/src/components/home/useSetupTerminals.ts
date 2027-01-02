import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { popoutTerminal } from '../../lib/popoutTerminal';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import type { GetSetUpReport } from './setUpReport';

/**
 * useSetupTerminals (PAN-8103) — opens the window of a sign-in or a setup step that needs the user.
 *
 * The server picks the command (`src/dashboard/server/services/setup-terminals.ts`). While the window
 * may be open, the checks are read again every 5 seconds, so the row turns done by itself.
 */

/** Mirrors SETUP_TERMINALS on the server. */
export type SetupTerminal = 'claude' | 'codex' | 'grok' | 'agy' | 'pi' | 'gh' | 'bubblewrap' | 'file-watchers';

export interface SetupTerminals {
  errors: Partial<Record<SetupTerminal, string>>;
  open: (id: SetupTerminal, title: string) => void;
}

/** What may become done now. Without `until` it is watched until it is. */
export interface SetupWatch {
  id: SetupTerminal;
  until?: number | undefined;
}

const WATCH_MS = 5_000;
const WATCH_LIMIT_MS = 10 * 60_000;

function isDone(id: SetupTerminal, report: GetSetUpReport | undefined): boolean {
  if (id === 'file-watchers') return true; // No check waits for it; the health poll sees the new limit.
  if (id === 'gh') return report?.auth?.gh.ok === true;
  if (id === 'bubblewrap') return report?.isolation?.bubblewrap.found === true;
  const agent = report?.codingAgents?.agents.find(({ prerequisiteId }) => prerequisiteId === id);
  return agent !== undefined && agent.signIn !== 'missing';
}

async function openTerminal(id: SetupTerminal, title: string): Promise<void> {
  const res = await fetch(`/api/prereqs/terminals/${id}`, { method: 'POST', headers: await dashboardMutationJsonHeaders() });
  const body = (await res.json().catch(() => ({}))) as { sessionName?: string; error?: string };
  if (!res.ok || !body.sessionName) throw new Error(body.error ?? `HTTP ${res.status}`);
  popoutTerminal(body.sessionName, title);
}

/** Reads the checks again every 5 seconds until the watched one is done. */
export function useSetupWatch(watch: SetupWatch | null): void {
  const queryClient = useQueryClient();

  useQuery({
    queryKey: ['setup-terminal-watch', watch?.id, watch?.until],
    enabled: watch !== null,
    queryFn: async () => {
      const res = await fetch('/api/prerequisites?refresh=1');
      if (res.ok) queryClient.setQueryData(['prerequisites'], await res.json());
      return Date.now();
    },
    refetchInterval: () =>
      watch !== null && Date.now() < (watch.until ?? Infinity) && !isDone(watch.id, queryClient.getQueryData(['prerequisites'])) ? WATCH_MS : false,
    // The terminal window may cover this one.
    refetchIntervalInBackground: true,
    retry: false,
  });
}

export function useSetupTerminals(): SetupTerminals {
  const [errors, setErrors] = useState<SetupTerminals['errors']>({});
  const [watch, setWatch] = useState<SetupWatch | null>(null);
  useSetupWatch(watch);

  const open = (id: SetupTerminal, title: string) => {
    setErrors((previous) => ({ ...previous, [id]: undefined }));
    void openTerminal(id, title).then(
      () => setWatch({ id, until: Date.now() + WATCH_LIMIT_MS }),
      (error: unknown) => setErrors((previous) => ({ ...previous, [id]: error instanceof Error ? error.message : String(error) })),
    );
  };

  return { errors, open };
}
