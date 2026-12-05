/**
 * Plan-usage collector settings read from `${OVERDECK_HOME}/config.yaml` (PAN-6054).
 *
 *   usage:
 *     claude_polling: true   # false: no server poll of Anthropic; statusline drops only
 *     refresh_minutes: 5     # 5 | 15 (5 is the minimum; any other value reads as 5)
 *     zai_site: z.ai         # z.ai | bigmodel: which z.ai host reads the GLM Coding Plan (PAN-6055)
 *     access:                # per-provider usage access, allowed | denied (PAN-6055 D-4)
 *       copilot: allowed
 *     sources:               # external CLIProxy hubs and HTTP quota sources (PAN-6055 D-6)
 *       - id: 3f9c2a1b       # 8 hex chars
 *         kind: hub          # hub | http
 *         url: https://hub.example.ts.net:8318
 *         label: Home hub    # optional
 *
 * `access` and `sources` are written only by `config-write.ts` (the plan-usage
 * admin routes); the settings API never returns them, so a Settings save
 * cannot overwrite them.
 *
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
import { isUsageProviderId } from './providers.js';
import { validateSourceUrl } from './source-url.js';

export type PlanUsageAccessValue = 'allowed' | 'denied';
export type PlanUsageZaiSite = 'z.ai' | 'bigmodel';
export type PlanUsageSourceKind = 'hub' | 'http';

export interface YamlPlanUsageSource {
  id: string;
  kind: PlanUsageSourceKind;
  url: string;
  label?: string;
}

export interface YamlPlanUsageConfig {
  claude_polling?: boolean;
  refresh_minutes?: number;
  preferred_accounts?: { claude?: string | null; codex?: string | null };
  zai_site?: PlanUsageZaiSite;
  access?: Record<string, PlanUsageAccessValue>;
  sources?: YamlPlanUsageSource[];
}

export interface PlanUsageSourceConfig {
  id: string;
  kind: PlanUsageSourceKind;
  url: string;
  label: string | null;
}

export type PlanUsageRefreshMinutes = 5 | 15;

export interface PlanUsageConfig {
  claudePolling: boolean;
  refreshMinutes: PlanUsageRefreshMinutes;
  /** PAN-6058: the pinned account key per provider; null = automatic (reset-first) order. */
  preferredAccounts: { claude: string | null; codex: string | null };
  zaiSite: PlanUsageZaiSite;
  access: Readonly<Record<string, PlanUsageAccessValue>>;
  sources: readonly PlanUsageSourceConfig[];
}

export const PLAN_USAGE_REFRESH_MINUTES: readonly PlanUsageRefreshMinutes[] = [5, 15];
export const PLAN_USAGE_ZAI_SITES: readonly PlanUsageZaiSite[] = ['z.ai', 'bigmodel'];
export const PLAN_USAGE_MAX_SOURCES = 10;
const SOURCE_ID_PATTERN = /^[0-9a-f]{8}$/;

const DEFAULTS: PlanUsageConfig = {
  claudePolling: true, refreshMinutes: 5, zaiSite: 'z.ai', access: {}, sources: [],
  preferredAccounts: { claude: null, codex: null },
};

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

export function isPlanUsageZaiSite(value: unknown): value is PlanUsageZaiSite {
  return typeof value === 'string' && (PLAN_USAGE_ZAI_SITES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Known provider ids with `allowed` or `denied`; anything else is dropped. */
function readAccess(value: unknown): Record<string, PlanUsageAccessValue> {
  if (!isRecord(value)) return {};
  const access: Record<string, PlanUsageAccessValue> = {};
  for (const [id, entry] of Object.entries(value)) {
    if (isUsageProviderId(id) && (entry === 'allowed' || entry === 'denied')) access[id] = entry;
  }
  return access;
}

/** Valid sources only (8-hex id, known kind, D-7 URL), first of each id, at most 10. */
function readSources(value: unknown): PlanUsageSourceConfig[] {
  if (!Array.isArray(value)) return [];
  const sources: PlanUsageSourceConfig[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const { id, kind, url, label } = entry;
    if (typeof id !== 'string' || !SOURCE_ID_PATTERN.test(id)) continue;
    if (kind !== 'hub' && kind !== 'http') continue;
    if (sources.some((source) => source.id === id)) continue;
    const checked = validateSourceUrl(url);
    if (!checked.ok) continue;
    sources.push({ id, kind, url: checked.url, label: typeof label === 'string' && label.trim() !== '' ? label.trim() : null });
    if (sources.length === PLAN_USAGE_MAX_SOURCES) break;
  }
  return sources;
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
      zaiSite: isPlanUsageZaiSite(usage?.zai_site) ? usage.zai_site : DEFAULTS.zaiSite,
      access: readAccess(usage?.access),
      sources: readSources(usage?.sources),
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
