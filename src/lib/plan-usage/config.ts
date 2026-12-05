/**
 * Plan-usage collector settings read from `${OVERDECK_HOME}/config.yaml` (PAN-6054).
 *
 *   usage:
 *     claude_polling: true   # false: no server poll of Anthropic; statusline drops only
 *     refresh_minutes: 5     # 5 | 15 (5 is the minimum; any other value reads as 5)
 *     preferred_accounts:    # PAN-6058: the pinned account per provider (unmasked key)
 *       codex: codex:pool:work.json
 *
 * `preferred_accounts` is written only by `savePreferredAccount`
 * (`./preferred-accounts.ts`, the usage drill-in's switch) and never exposed by
 * `GET /api/settings`, because it carries CLIProxy auth file names.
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

export interface YamlPlanUsageConfig {
  claude_polling?: boolean;
  refresh_minutes?: number;
  preferred_accounts?: { claude?: string | null; codex?: string | null };
}

export type PlanUsageRefreshMinutes = 5 | 15;

export interface PlanUsageConfig {
  claudePolling: boolean;
  refreshMinutes: PlanUsageRefreshMinutes;
  /** PAN-6058: the pinned account key per provider; null = automatic (reset-first) order. */
  preferredAccounts: { claude: string | null; codex: string | null };
}

export const PLAN_USAGE_REFRESH_MINUTES: readonly PlanUsageRefreshMinutes[] = [5, 15];

const DEFAULTS: PlanUsageConfig = { claudePolling: true, refreshMinutes: 5, preferredAccounts: { claude: null, codex: null } };

const ACCOUNT_KEY = /^(claude|codex):(native|pool:[^\s]+)$/;

/** A pinned key is kept only when it is well formed and names an account of its own provider. */
function preferredKey(value: unknown, provider: 'claude' | 'codex'): string | null {
  if (typeof value !== 'string') return null;
  const match = ACCOUNT_KEY.exec(value);
  return match !== null && match[1] === provider ? value : null;
}

let cached: PlanUsageConfig | undefined;

export function isPlanUsageRefreshMinutes(value: unknown): value is PlanUsageRefreshMinutes {
  return typeof value === 'number' && (PLAN_USAGE_REFRESH_MINUTES as readonly number[]).includes(value);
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
      preferredAccounts: {
        claude: preferredKey(usage?.preferred_accounts?.claude, 'claude'),
        codex: preferredKey(usage?.preferred_accounts?.codex, 'codex'),
      },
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
