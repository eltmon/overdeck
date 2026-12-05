/** PAN-6054: the `usage` (plan-usage collector) block of the settings API, kept out of settings-api.ts (a god file). PAN-6057 adds the limit settings. */
import {
  isPlanUsageFallbackModel,
  isPlanUsageIdleCompaction,
  isPlanUsageRefreshMinutes,
  isPlanUsageWarnPercent,
  readPlanUsageConfig,
  type PlanUsageIdleCompaction,
} from './plan-usage/config.js';

export interface ApiUsageConfig {
  claude_polling?: boolean;
  refresh_minutes?: number;
  warn_percent?: number;
  notify?: boolean;
  auto_continue?: boolean;
  snooze_limited?: boolean;
  fallback_model?: string | null;
  idle_compaction?: PlanUsageIdleCompaction;
}

const BOOLEAN_KEYS = ['claude_polling', 'notify', 'auto_continue', 'snooze_limited'] as const;

export function validateUsageSettings(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push('usage must be an object');
    return;
  }
  const usage = value as ApiUsageConfig;
  for (const key of BOOLEAN_KEYS) {
    if (usage[key] !== undefined && typeof usage[key] !== 'boolean') {
      errors.push(`usage.${key} must be true or false`);
    }
  }
  if (usage.refresh_minutes !== undefined && !isPlanUsageRefreshMinutes(usage.refresh_minutes)) {
    errors.push('usage.refresh_minutes must be 5 or 15');
  }
  if (usage.warn_percent !== undefined && !isPlanUsageWarnPercent(usage.warn_percent)) {
    errors.push('usage.warn_percent must be a whole number from 50 to 99');
  }
  if (
    usage.fallback_model !== undefined &&
    usage.fallback_model !== null &&
    !isPlanUsageFallbackModel(usage.fallback_model)
  ) {
    errors.push('usage.fallback_model must be null or a model id (letters, digits and . _ : [ ] / -, at most 128)');
  }
  if (usage.idle_compaction !== undefined && !isPlanUsageIdleCompaction(usage.idle_compaction)) {
    errors.push('usage.idle_compaction must be on_return, before_cache_expiry or never');
  }
}

/** Every usage key with its default when the `usage:` block is absent; `fallback_model` is null when unset. */
export function usageSettingsFromConfig(): ApiUsageConfig {
  const config = readPlanUsageConfig();
  return {
    claude_polling: config.claudePolling,
    refresh_minutes: config.refreshMinutes,
    warn_percent: config.warnPercent,
    notify: config.notify,
    auto_continue: config.autoContinue,
    snooze_limited: config.snoozeLimited,
    fallback_model: config.fallbackModel,
    idle_compaction: config.idleCompaction,
  };
}
