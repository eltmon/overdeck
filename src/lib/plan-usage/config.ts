/**
 * Plan-usage collector settings read from `${OVERDECK_HOME}/config.yaml` (PAN-6054).
 *
 *   usage:
 *     claude_polling: true   # false: no server poll of Anthropic; statusline drops only
 *     refresh_minutes: 5     # 5 | 15 (5 is the minimum; any other value reads as 5)
 *     model_prices:          # PAN-6056: read-time price overrides, USD per 1M tokens
 *       my-model: { input: 2, output: 8 }     # blank cache rates use the input price
 *       my-alias: { map_to: claude-opus-4-8 } # price this model as another model
 *
 * Copies `../currency/display-config.ts`: a sync read, cached until a
 * Settings save calls `invalidatePlanUsageConfig()`. It is sync because its
 * documented sync caller is `loadSettingsApi()` (via `usageSettingsFromConfig`
 * in `../settings-api-usage.ts`); the plan-usage service reads the cached
 * value, so the file is read once per save, never per tick. Validation of
 * saved values happens in `settings-api-usage.ts`; this reader maps anything
 * invalid to the defaults.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

import { getOverdeckHome } from '../paths.js';

export interface YamlModelPriceOverride {
  map_to?: string;        // price this model as another model id
  input?: number;         // USD per 1M tokens
  output?: number;
  cache_read?: number;    // blank ⇒ input price
  cache_write?: number;
}

export interface YamlPlanUsageConfig {
  claude_polling?: boolean;
  refresh_minutes?: number;
  model_prices?: Record<string, YamlModelPriceOverride>;
}

/** One validated `usage.model_prices` row (PAN-6056). Rates are USD per 1M tokens. */
export interface ModelPriceOverride {
  mapTo?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export type PlanUsageRefreshMinutes = 5 | 15;

export interface PlanUsageConfig {
  claudePolling: boolean;
  refreshMinutes: PlanUsageRefreshMinutes;
  modelPrices: Readonly<Record<string, ModelPriceOverride>>;
}

export const PLAN_USAGE_REFRESH_MINUTES: readonly PlanUsageRefreshMinutes[] = [5, 15];

const DEFAULTS: PlanUsageConfig = { claudePolling: true, refreshMinutes: 5, modelPrices: {} };

let cached: PlanUsageConfig | undefined;

export function isPlanUsageRefreshMinutes(value: unknown): value is PlanUsageRefreshMinutes {
  return typeof value === 'number' && (PLAN_USAGE_REFRESH_MINUTES as readonly number[]).includes(value);
}

const PRICE_FIELDS = [
  ['input', 'input'],
  ['output', 'output'],
  ['cache_read', 'cacheRead'],
  ['cache_write', 'cacheWrite'],
] as const;

/**
 * Parse one `model_prices` row. Returns null for an invalid row (a rate that
 * is not a finite number ≥ 0, an empty `map_to`) or a row that sets nothing.
 */
function parseModelPriceRow(raw: unknown): ModelPriceOverride | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const out: ModelPriceOverride = {};
  if (row['map_to'] !== undefined) {
    if (typeof row['map_to'] !== 'string' || row['map_to'].trim() === '') return null;
    out.mapTo = row['map_to'].trim();
  }
  for (const [yamlKey, key] of PRICE_FIELDS) {
    const value = row[yamlKey];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function parseModelPrices(raw: unknown): Record<string, ModelPriceOverride> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, ModelPriceOverride> = {};
  for (const [model, row] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = model.trim() ? parseModelPriceRow(row) : null;
    if (parsed) out[model.trim()] = parsed;
  }
  return out;
}

export function readPlanUsageConfig(): PlanUsageConfig {
  if (cached) return cached;
  let config = DEFAULTS;
  try {
    const parsed = yaml.load(readFileSync(join(getOverdeckHome(), 'config.yaml'), 'utf8')) as
      | { usage?: YamlPlanUsageConfig }
      | null
      | undefined;
    const usage = parsed?.usage;
    config = {
      claudePolling: typeof usage?.claude_polling === 'boolean' ? usage.claude_polling : DEFAULTS.claudePolling,
      refreshMinutes: isPlanUsageRefreshMinutes(usage?.refresh_minutes) ? usage.refresh_minutes : DEFAULTS.refreshMinutes,
      modelPrices: parseModelPrices(usage?.model_prices),
    };
  } catch {
    // Missing or unreadable config.yaml keeps the defaults.
  }
  cached = config;
  return cached;
}

/** Forget the cached YAML so the next read re-parses it. A Settings save calls this. */
export function invalidatePlanUsageConfig(): void {
  cached = undefined;
}
