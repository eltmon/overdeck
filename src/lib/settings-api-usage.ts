/**
 * PAN-6054: the `usage` (plan-usage collector) block of the settings API, kept out of settings-api.ts (a god file).
 *
 * PAN-6055 D-3: the settings API carries only `claude_polling`,
 * `refresh_minutes` and `zai_site`, and (PAN-6057) the limit settings.
 * `usage.access` and `usage.sources` are written by the plan-usage admin
 * routes (`plan-usage/config-write.ts`), so any other key in a settings PUT
 * is refused rather than written back.
 * PAN-6056 adds `model_prices`, the read-time price overrides and mappings,
 * which the Usage page's Model prices dialog saves through the settings API.
 */
import {
  isPlanUsageFallbackModel,
  isPlanUsageIdleCompaction,
  isPlanUsageRefreshMinutes,
  isPlanUsageWarnPercent,
  isPlanUsageZaiSite,
  readPlanUsageConfig,
  type PlanUsageIdleCompaction,
  type PlanUsageZaiSite,
  type YamlModelPriceOverride,
} from './plan-usage/config.js';

export interface ApiUsageConfig {
  claude_polling?: boolean;
  refresh_minutes?: number;
  zai_site?: PlanUsageZaiSite;
  warn_percent?: number;
  notify?: boolean;
  auto_continue?: boolean;
  snooze_limited?: boolean;
  fallback_model?: string | null;
  idle_compaction?: PlanUsageIdleCompaction;
  /** PAN-6056: read-time price overrides and model mappings, USD per 1M tokens. A save replaces the whole map. */
  model_prices?: Record<string, YamlModelPriceOverride>;
}

const PRICE_RATE_FIELDS = ['input', 'output', 'cache_read', 'cache_write'] as const;

function validateModelPrices(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push('usage.model_prices must be an object');
    return;
  }
  for (const [model, row] of Object.entries(value as Record<string, unknown>)) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      errors.push(`usage.model_prices.${model} must be an object`);
      continue;
    }
    const fields = row as Record<string, unknown>;
    if (fields['map_to'] !== undefined && (typeof fields['map_to'] !== 'string' || fields['map_to'].trim() === '')) {
      errors.push(`usage.model_prices.${model}.map_to must be a non-empty string`);
    }
    for (const field of PRICE_RATE_FIELDS) {
      const rate = fields[field];
      if (rate !== undefined && (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0)) {
        errors.push(`usage.model_prices.${model}.${field} must be a number ≥ 0`);
      }
    }
  }
}

const SETTINGS_USAGE_KEYS = new Set([
  'claude_polling', 'refresh_minutes', 'zai_site',
  'warn_percent', 'notify', 'auto_continue', 'snooze_limited', 'fallback_model', 'idle_compaction',
  'model_prices',
]);
const BOOLEAN_KEYS = ['claude_polling', 'notify', 'auto_continue', 'snooze_limited'] as const;

export function validateUsageSettings(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push('usage must be an object');
    return;
  }
  for (const key of Object.keys(value)) {
    if (!SETTINGS_USAGE_KEYS.has(key)) errors.push(`usage.${key} is not a settings field`);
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
  if (usage.zai_site !== undefined && !isPlanUsageZaiSite(usage.zai_site)) {
    errors.push('usage.zai_site must be z.ai or bigmodel');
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
  validateModelPrices(usage.model_prices, errors);
}

function usageModelPrices(): Record<string, YamlModelPriceOverride> {
  const modelPrices: Record<string, YamlModelPriceOverride> = {};
  for (const [model, row] of Object.entries(readPlanUsageConfig().modelPrices)) {
    modelPrices[model] = {
      ...(row.mapTo !== undefined ? { map_to: row.mapTo } : {}),
      ...(row.input !== undefined ? { input: row.input } : {}),
      ...(row.output !== undefined ? { output: row.output } : {}),
      ...(row.cacheRead !== undefined ? { cache_read: row.cacheRead } : {}),
      ...(row.cacheWrite !== undefined ? { cache_write: row.cacheWrite } : {}),
    };
  }
  return modelPrices;
}

/** Every settings-API usage key with its default when the `usage:` block is absent; `fallback_model` is null when unset. */
export function usageSettingsFromConfig(): ApiUsageConfig {
  const config = readPlanUsageConfig();
  return {
    claude_polling: config.claudePolling,
    refresh_minutes: config.refreshMinutes,
    zai_site: config.zaiSite,
    warn_percent: config.warnPercent,
    notify: config.notify,
    auto_continue: config.autoContinue,
    snooze_limited: config.snoozeLimited,
    fallback_model: config.fallbackModel,
    idle_compaction: config.idleCompaction,
    model_prices: usageModelPrices(),
  };
}
