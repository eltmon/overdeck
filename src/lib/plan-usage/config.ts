/**
 * Plan-usage collector settings read from `${OVERDECK_HOME}/config.yaml` (PAN-6054).
 *
 *   usage:
 *     claude_polling: true   # false: no server poll of Anthropic; statusline drops only
 *     refresh_minutes: 5     # 5 | 15 (5 is the minimum; any other value reads as 5)
 *     # PAN-6057 (limits): every key optional; an invalid value reads as its default.
 *     warn_percent: 80       # integer 50..99: near-limit warning threshold
 *     notify: true           # desktop notification + TTS near a limit and on a hold
 *     auto_continue: true    # continue held conversations when the limit resets
 *     snooze_limited: false  # snooze a held conversation until its reset
 *     fallback_model: null   # model for new conversations when the default is out of usage; null = off
 *     idle_compaction: on_return # on_return | before_cache_expiry | never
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

export type PlanUsageIdleCompaction = 'on_return' | 'before_cache_expiry' | 'never';

export interface YamlPlanUsageConfig {
  claude_polling?: boolean;
  refresh_minutes?: number;
  warn_percent?: number;
  notify?: boolean;
  auto_continue?: boolean;
  snooze_limited?: boolean;
  fallback_model?: string | null;
  idle_compaction?: PlanUsageIdleCompaction;
}

export type PlanUsageRefreshMinutes = 5 | 15;

export interface PlanUsageConfig {
  claudePolling: boolean;
  refreshMinutes: PlanUsageRefreshMinutes;
  warnPercent: number;
  notify: boolean;
  autoContinue: boolean;
  snoozeLimited: boolean;
  /** Unset (null) means no fallback substitution ever; there is no default model (repo rule). */
  fallbackModel: string | null;
  idleCompaction: PlanUsageIdleCompaction;
}

export const PLAN_USAGE_REFRESH_MINUTES: readonly PlanUsageRefreshMinutes[] = [5, 15];
export const PLAN_USAGE_IDLE_COMPACTION: readonly PlanUsageIdleCompaction[] = ['on_return', 'before_cache_expiry', 'never'];
export const PLAN_USAGE_WARN_PERCENT_MIN = 50;
export const PLAN_USAGE_WARN_PERCENT_MAX = 99;
const FALLBACK_MODEL_PATTERN = /^[A-Za-z0-9._:\[\]\/-]{1,128}$/;

const DEFAULTS: PlanUsageConfig = {
  claudePolling: true,
  refreshMinutes: 5,
  warnPercent: 80,
  notify: true,
  autoContinue: true,
  snoozeLimited: false,
  fallbackModel: null,
  idleCompaction: 'on_return',
};

let cached: PlanUsageConfig | undefined;

export function isPlanUsageRefreshMinutes(value: unknown): value is PlanUsageRefreshMinutes {
  return typeof value === 'number' && (PLAN_USAGE_REFRESH_MINUTES as readonly number[]).includes(value);
}

export function isPlanUsageWarnPercent(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= PLAN_USAGE_WARN_PERCENT_MIN &&
    value <= PLAN_USAGE_WARN_PERCENT_MAX
  );
}

export function isPlanUsageFallbackModel(value: unknown): value is string {
  return typeof value === 'string' && FALLBACK_MODEL_PATTERN.test(value);
}

export function isPlanUsageIdleCompaction(value: unknown): value is PlanUsageIdleCompaction {
  return typeof value === 'string' && (PLAN_USAGE_IDLE_COMPACTION as readonly string[]).includes(value);
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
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
      claudePolling: boolOr(usage?.claude_polling, DEFAULTS.claudePolling),
      refreshMinutes: isPlanUsageRefreshMinutes(usage?.refresh_minutes) ? usage.refresh_minutes : DEFAULTS.refreshMinutes,
      warnPercent: isPlanUsageWarnPercent(usage?.warn_percent) ? usage.warn_percent : DEFAULTS.warnPercent,
      notify: boolOr(usage?.notify, DEFAULTS.notify),
      autoContinue: boolOr(usage?.auto_continue, DEFAULTS.autoContinue),
      snoozeLimited: boolOr(usage?.snooze_limited, DEFAULTS.snoozeLimited),
      fallbackModel: isPlanUsageFallbackModel(usage?.fallback_model) ? usage.fallback_model : DEFAULTS.fallbackModel,
      idleCompaction: isPlanUsageIdleCompaction(usage?.idle_compaction) ? usage.idle_compaction : DEFAULTS.idleCompaction,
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
