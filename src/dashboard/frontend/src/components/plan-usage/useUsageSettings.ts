/**
 * PAN-6057: the `usage` settings block with its defaults (the server's
 * `readPlanUsageConfig` defaults, WI-1), read from the shared ['settings']
 * query. Shared by the fallback model, the near-limit Needs-you rows, the
 * limit card and compact-and-send.
 */
import { useContext } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import type { SettingsConfig } from '../Settings/types';
import { useSettingsQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';

export type IdleCompactionMode = 'on_return' | 'before_cache_expiry' | 'never';

export interface UsageSettings {
  warnPercent: number;
  notify: boolean;
  autoContinue: boolean;
  snoozeLimited: boolean;
  /** Null: no fallback substitution ever. */
  fallbackModel: string | null;
  idleCompaction: IdleCompactionMode;
}

export const USAGE_SETTINGS_DEFAULTS: UsageSettings = {
  warnPercent: 80,
  notify: true,
  autoContinue: true,
  snoozeLimited: false,
  fallbackModel: null,
  idleCompaction: 'on_return',
};

/** The usage block of a settings response, defaults filled in. */
export function usageSettingsFrom(config: SettingsConfig | null | undefined): UsageSettings {
  const usage = config?.usage;
  const d = USAGE_SETTINGS_DEFAULTS;
  return {
    warnPercent: typeof usage?.warn_percent === 'number' ? usage.warn_percent : d.warnPercent,
    notify: typeof usage?.notify === 'boolean' ? usage.notify : d.notify,
    autoContinue: typeof usage?.auto_continue === 'boolean' ? usage.auto_continue : d.autoContinue,
    snoozeLimited: typeof usage?.snooze_limited === 'boolean' ? usage.snooze_limited : d.snoozeLimited,
    fallbackModel: typeof usage?.fallback_model === 'string' && usage.fallback_model ? usage.fallback_model : null,
    idleCompaction: usage?.idle_compaction ?? d.idleCompaction,
  };
}

export function useUsageSettings(): UsageSettings {
  const { data } = useSettingsQuery();
  return usageSettingsFrom(data);
}

/**
 * The settings another observer already fetched, read on render with no
 * request and no subscription; the defaults without a QueryClient or before
 * the first fetch. For always-mounted surfaces such as the composer.
 */
export function useCachedUsageSettings(): UsageSettings {
  const client = useContext(QueryClientContext);
  return usageSettingsFrom(client?.getQueryData<SettingsConfig>(['settings']));
}
