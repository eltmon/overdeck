/**
 * Settings → Browser → Agents & memory data (PAN-6042 §5.11): `GET` and `PUT
 * /api/browser/agent-access`. The PUT takes any subset of the settings; a project set to null
 * loses its override.
 */
import type { BrowserAgentAccessSettings, BrowserAgentAccessUpdate } from '@overdeck/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { fetchWithTimeout } from '../../../lib/apiFetch';
import { dashboardMutationJsonHeaders, ensureDashboardSession } from '../../../lib/wsTransport';
import { BrowserRouteError } from './browserSettingsApi';

export const AGENT_ACCESS_KEY = ['browser', 'agent-access'] as const;
const PATH = '/api/browser/agent-access';

async function answer(res: Response, fallback: string): Promise<BrowserAgentAccessSettings> {
  if (res.ok) return res.json() as Promise<BrowserAgentAccessSettings>;
  const body = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
  throw new BrowserRouteError(body?.error ?? 'error', body?.message ?? body?.error ?? `${fallback} (HTTP ${res.status})`);
}

export function useAgentAccessSettings() {
  return useQuery({
    queryKey: AGENT_ACCESS_KEY,
    queryFn: async () => {
      await ensureDashboardSession();
      return answer(await fetchWithTimeout(PATH, { credentials: 'include' }), 'Could not read agent browser settings');
    },
  });
}

export function useWriteAgentAccess() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: BrowserAgentAccessUpdate) => {
      await ensureDashboardSession();
      const res = await fetchWithTimeout(PATH, {
        method: 'PUT',
        credentials: 'include',
        headers: await dashboardMutationJsonHeaders(),
        body: JSON.stringify(input),
      });
      return answer(res, 'Could not save agent browser settings');
    },
    onSuccess: (settings) => queryClient.setQueryData(AGENT_ACCESS_KEY, settings),
  });
}
