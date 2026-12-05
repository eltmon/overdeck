/** PAN-6054: the `usage` (plan-usage collector) block of the settings API, kept out of settings-api.ts (a god file). */
import { isPlanUsageRefreshMinutes, readPlanUsageConfig, type YamlModelPriceOverride } from './plan-usage/config.js';

export interface ApiUsageConfig {
  claude_polling?: boolean;
  refresh_minutes?: number;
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

export function validateUsageSettings(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push('usage must be an object');
    return;
  }
  const { claude_polling, refresh_minutes, model_prices } = value as ApiUsageConfig;
  if (claude_polling !== undefined && typeof claude_polling !== 'boolean') {
    errors.push('usage.claude_polling must be true or false');
  }
  if (refresh_minutes !== undefined && !isPlanUsageRefreshMinutes(refresh_minutes)) {
    errors.push('usage.refresh_minutes must be 5 or 15');
  }
  validateModelPrices(model_prices, errors);
}

/** Default `{ claude_polling: true, refresh_minutes: 5, model_prices: {} }` when the `usage:` block is absent. */
export function usageSettingsFromConfig(): ApiUsageConfig {
  const config = readPlanUsageConfig();
  const modelPrices: Record<string, YamlModelPriceOverride> = {};
  for (const [model, row] of Object.entries(config.modelPrices)) {
    modelPrices[model] = {
      ...(row.mapTo !== undefined ? { map_to: row.mapTo } : {}),
      ...(row.input !== undefined ? { input: row.input } : {}),
      ...(row.output !== undefined ? { output: row.output } : {}),
      ...(row.cacheRead !== undefined ? { cache_read: row.cacheRead } : {}),
      ...(row.cacheWrite !== undefined ? { cache_write: row.cacheWrite } : {}),
    };
  }
  return { claude_polling: config.claudePolling, refresh_minutes: config.refreshMinutes, model_prices: modelPrices };
}
