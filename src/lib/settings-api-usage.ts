/** PAN-6054: the `usage` (plan-usage collector) block of the settings API, kept out of settings-api.ts (a god file). */
import { isPlanUsageRefreshMinutes, readPlanUsageConfig } from './plan-usage/config.js';

export interface ApiUsageConfig {
  claude_polling?: boolean;
  refresh_minutes?: number;
}

export function validateUsageSettings(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push('usage must be an object');
    return;
  }
  const { claude_polling, refresh_minutes } = value as ApiUsageConfig;
  if (claude_polling !== undefined && typeof claude_polling !== 'boolean') {
    errors.push('usage.claude_polling must be true or false');
  }
  if (refresh_minutes !== undefined && !isPlanUsageRefreshMinutes(refresh_minutes)) {
    errors.push('usage.refresh_minutes must be 1, 5 or 15');
  }
}

/** Default `{ claude_polling: true, refresh_minutes: 5 }` when the `usage:` block is absent. */
export function usageSettingsFromConfig(): ApiUsageConfig {
  const config = readPlanUsageConfig();
  return { claude_polling: config.claudePolling, refresh_minutes: config.refreshMinutes };
}
