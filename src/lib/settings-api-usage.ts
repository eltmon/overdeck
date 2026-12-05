/**
 * PAN-6054: the `usage` (plan-usage collector) block of the settings API, kept out of settings-api.ts (a god file).
 *
 * PAN-6055 D-3: the settings API carries only `claude_polling`,
 * `refresh_minutes` and `zai_site`. `usage.access` and `usage.sources` are
 * written by the plan-usage admin routes (`plan-usage/config-write.ts`), so
 * any other key in a settings PUT is refused rather than written back.
 */
import { isPlanUsageRefreshMinutes, isPlanUsageZaiSite, readPlanUsageConfig, type PlanUsageZaiSite } from './plan-usage/config.js';

export interface ApiUsageConfig {
  claude_polling?: boolean;
  refresh_minutes?: number;
  zai_site?: PlanUsageZaiSite;
}

const SETTINGS_USAGE_KEYS = new Set(['claude_polling', 'refresh_minutes', 'zai_site']);

export function validateUsageSettings(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push('usage must be an object');
    return;
  }
  for (const key of Object.keys(value)) {
    if (!SETTINGS_USAGE_KEYS.has(key)) errors.push(`usage.${key} is not a settings field`);
  }
  const { claude_polling, refresh_minutes, zai_site } = value as ApiUsageConfig;
  if (claude_polling !== undefined && typeof claude_polling !== 'boolean') {
    errors.push('usage.claude_polling must be true or false');
  }
  if (refresh_minutes !== undefined && !isPlanUsageRefreshMinutes(refresh_minutes)) {
    errors.push('usage.refresh_minutes must be 5 or 15');
  }
  if (zai_site !== undefined && !isPlanUsageZaiSite(zai_site)) {
    errors.push('usage.zai_site must be z.ai or bigmodel');
  }
}

/** Default `{ claude_polling: true, refresh_minutes: 5, zai_site: 'z.ai' }` when the `usage:` block is absent. */
export function usageSettingsFromConfig(): ApiUsageConfig {
  const config = readPlanUsageConfig();
  return { claude_polling: config.claudePolling, refresh_minutes: config.refreshMinutes, zai_site: config.zaiSite };
}
