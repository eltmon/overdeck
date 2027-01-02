import { useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

/**
 * useSetupInstalls (PAN-6557) — starts the install jobs behind Get set up and polls them.
 *
 * The server runs the jobs (`src/lib/setup-installer.ts`), so a job another tab or the dashboard's
 * own start began shows here too. The types mirror that file.
 */

export type SetupInstallTarget = 'tools' | 'herdr' | 'tmux' | 'gh' | 'socat' | 'claude' | 'codex' | 'pi' | 'opencode' | 'agy' | 'ollama' | 'ollama-model';
export type SetupInstallBlock = 'unsupported-platform';
export interface SetupInstallMissing {
  names: string[];
  bytes: number;
}
interface SetupInstallAttempt {
  trigger: 'button' | 'boot';
  startedAt: string;
}
export type SetupInstallJob =
  | { state: 'idle' }
  | (SetupInstallAttempt & { state: 'running'; detail: string | null; missing: SetupInstallMissing | null })
  | (SetupInstallAttempt & { state: 'waiting'; reason: 'offline' | 'low-data'; retryAt: string; missing: SetupInstallMissing | null })
  | (SetupInstallAttempt & { state: 'succeeded'; finishedAt: string })
  | (SetupInstallAttempt & { state: 'failed'; finishedAt: string; message: string });
export interface SetupInstallStatus {
  block: SetupInstallBlock | null;
  job: SetupInstallJob;
}
export type SetupInstallTargets = Record<SetupInstallTarget, SetupInstallStatus>;

interface SetupInstallsData {
  /** The dashboard has not decided yet what it installs by itself (PAN-8103). */
  starting: boolean;
  targets: SetupInstallTargets;
  /** A job was seen working; it stays true, so Home keeps the card with its finished rows. */
  ranThisVisit: boolean;
}

export interface SetupInstalls {
  /** Null until the server answered, and when it cannot (an older server). */
  targets: SetupInstallTargets | null;
  /** The dashboard has not decided yet what it installs by itself. */
  starting: boolean;
  ranThisVisit: boolean;
  /** Why the last request to start a target's install was refused or failed. */
  requestErrors: Partial<Record<SetupInstallTarget, string>>;
  install: (target: SetupInstallTarget) => void;
}

const QUERY_KEY = ['setup-installs'];
const POLL_MS = 2000;

const runningTargets = (targets: SetupInstallTargets) =>
  (Object.keys(targets) as SetupInstallTarget[]).filter((target) => targets[target].job.state === 'running');

/** A job that installs something, or will. The start of the dashboard also checks tools that are all there. */
export const isAtWork = ({ job }: SetupInstallStatus): boolean =>
  job.state === 'waiting' || (job.state === 'running' && (job.trigger === 'button' || job.missing !== null));

/** Ollama has its rows in Settings, so its job does not open the card of Home. */
const isOnHome = (target: string): boolean => target !== 'ollama' && target !== 'ollama-model';

const needsPolling = ({ starting, targets }: SetupInstallsData): boolean =>
  starting || Object.values(targets).some(({ job }) => job.state === 'running' || job.state === 'waiting');

/**
 * Reads the jobs. A target that was running in the cached value and is not any more has new check
 * results, so the report is refetched here: once, however many components use the hook.
 */
async function fetchInstalls(queryClient: QueryClient): Promise<SetupInstallsData> {
  const res = await fetch('/api/prereqs/installs');
  if (!res.ok) throw new Error('Failed to read the install status');
  const { targets, starting = false } = (await res.json()) as { targets?: SetupInstallTargets; starting?: boolean };
  if (!targets) throw new Error('The install status has no targets');
  const previous = queryClient.getQueryData<SetupInstallsData>(QUERY_KEY);
  const running = runningTargets(targets);
  if (previous && runningTargets(previous.targets).some((target) => !running.includes(target))) {
    // Invalidation alone reuses an unfinished first fetch, which may predate the install.
    const report = { queryKey: ['prerequisites'], exact: true };
    await queryClient.cancelQueries(report);
    void queryClient.invalidateQueries(report);
  }
  return { starting, targets, ranThisVisit: Object.entries(targets).some(([target, status]) => isOnHome(target) && isAtWork(status)) || previous?.ranThisVisit === true };
}

async function requestInstall(target: SetupInstallTarget): Promise<SetupInstallStatus> {
  const headers = await dashboardMutationJsonHeaders();
  const res = await fetch(`/api/prereqs/installs/${target}`, { method: 'POST', headers });
  if (!res.ok) throw new Error(`Overdeck could not start it (HTTP ${res.status}).`);
  return res.json();
}

export function useSetupInstalls(): SetupInstalls {
  const queryClient = useQueryClient();
  const [requestErrors, setRequestErrors] = useState<SetupInstalls['requestErrors']>({});
  const { data } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => fetchInstalls(queryClient),
    refetchInterval: (query) => (query.state.data && needsPolling(query.state.data) ? POLL_MS : false),
    retry: false,
  });

  const install = (target: SetupInstallTarget) => {
    setRequestErrors((errors) => ({ ...errors, [target]: undefined }));
    void requestInstall(target)
      .then(
        (status) => {
          // Cache the running job now: one that ends before the next read would otherwise never be
          // seen running, and the report would not be refetched.
          queryClient.setQueryData<SetupInstallsData>(QUERY_KEY, (previous) =>
            previous && { ...previous, targets: { ...previous.targets, [target]: status }, ranThisVisit: previous.ranThisVisit || isOnHome(target) });
        },
        (error: unknown) => {
          const message = error instanceof Error && error.message ? error.message : 'Overdeck could not start it.';
          setRequestErrors((errors) => ({ ...errors, [target]: message }));
        },
      )
      .then(() => queryClient.invalidateQueries({ queryKey: QUERY_KEY }));
  };

  return { targets: data?.targets ?? null, starting: data?.starting ?? false, ranThisVisit: data?.ranThisVisit ?? false, requestErrors, install };
}
