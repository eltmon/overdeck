import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { dashboardMutationJsonHeaders, ensureDashboardSession } from '../../../lib/wsTransport';

export type AgentIsolationValueSource = 'config' | 'default';

export interface AgentIsolationSettingsView {
  enabled: boolean;
  allow_docker: boolean;
  allow_write: string[];
  sources: {
    enabled: AgentIsolationValueSource;
    allow_docker: AgentIsolationValueSource;
    allow_write: AgentIsolationValueSource;
  };
  ignored_allow_write: Array<{ entry: string; reason: string }>;
  config_path: string;
}

export interface AgentIsolationSettingsPatch {
  enabled?: boolean;
  allow_docker?: boolean;
  allow_write?: string[];
}

async function fetchAgentIsolationSettings(): Promise<AgentIsolationSettingsView> {
  await ensureDashboardSession();
  const res = await fetch('/api/agent-isolation/settings', { credentials: 'include' });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Failed to fetch agent isolation settings (HTTP ${res.status})`);
  }
  return res.json();
}

/**
 * Settings → Security's Agent isolation panel (PAN-6196): reads/writes `agents.isolation`
 * through the dedicated settings door. Mirrors useSemgrepSettings; no `refetchInterval`.
 */
export function useAgentIsolationSettings() {
  const queryClient = useQueryClient();
  const { data: settings, error: loadErrorObj } = useQuery({
    queryKey: ['agent-isolation-settings'],
    queryFn: fetchAgentIsolationSettings,
  });

  const [serverError, setServerError] = useState<string | null>(null);
  const [queueSaving, setQueueSaving] = useState(false);
  const pendingRef = useRef<AgentIsolationSettingsPatch | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);

  const putSettings = async (patch: AgentIsolationSettingsPatch): Promise<AgentIsolationSettingsView> => {
    await ensureDashboardSession();
    const res = await fetch('/api/agent-isolation/settings', {
      method: 'PUT',
      credentials: 'include',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify(patch),
    });
    const body = (await res.json().catch(() => null)) as AgentIsolationSettingsView | { error?: string } | null;
    if (!res.ok) {
      const detail = (res.status === 400 || res.status === 422)
        ? (body as { error?: string } | null)?.error ?? 'Invalid agent isolation settings'
        : `Failed to save agent isolation settings (HTTP ${res.status})`;
      throw new Error(detail);
    }
    return body as AgentIsolationSettingsView;
  };

  const drain = (): Promise<void> => {
    if (inFlightRef.current) return inFlightRef.current;
    const run = (async () => {
      while (pendingRef.current) {
        const next = pendingRef.current;
        pendingRef.current = null;
        try {
          const body = await putSettings(next);
          setServerError(null);
          // An older GET still in flight when this PUT resolves could otherwise land
          // after setQueryData and overwrite the saved value with a stale read.
          await queryClient.cancelQueries({ queryKey: ['agent-isolation-settings'] });
          queryClient.setQueryData(['agent-isolation-settings'], body);
        } catch (err) {
          setServerError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    inFlightRef.current = run.finally(() => {
      inFlightRef.current = null;
      setQueueSaving(pendingRef.current !== null);
    });
    return inFlightRef.current;
  };

  const save = (patch: AgentIsolationSettingsPatch) => {
    pendingRef.current = { ...pendingRef.current, ...patch };
    setQueueSaving(true);
    void drain();
  };

  return {
    settings,
    loadError: loadErrorObj ? (loadErrorObj instanceof Error ? loadErrorObj.message : String(loadErrorObj)) : null,
    save,
    saving: queueSaving,
    serverError,
  };
}
