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
 *     zai_site: z.ai         # z.ai | bigmodel: which z.ai host reads the GLM Coding Plan (PAN-6055)
 *     access:                # per-provider usage access, allowed | denied (PAN-6055 D-4)
 *       copilot: allowed
 *     sources:               # external CLIProxy hubs and HTTP quota sources (PAN-6055 D-6)
 *       - id: 3f9c2a1b       # 8 hex chars
 *         kind: hub          # hub | http
 *         url: https://hub.example.ts.net:8318
 *         label: Home hub    # optional
 *     model_prices:          # PAN-6056: read-time price overrides, USD per 1M tokens
 *       my-model: { input: 2, output: 8 }     # blank cache rates use the input price
 *       my-alias: { map_to: claude-opus-4-8 } # price this model as another model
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

export interface YamlModelPriceOverride {
  map_to?: string;        // price this model as another model id
  input?: number;         // USD per 1M tokens
  output?: number;
  cache_read?: number;    // blank ⇒ input price
  cache_write?: number;
}
export type PlanUsageIdleCompaction = 'on_return' | 'before_cache_expiry' | 'never';

export interface YamlPlanUsageConfig {
  claude_polling?: boolean;
  refresh_minutes?: number;
  preferred_accounts?: { claude?: string | null; codex?: string | null };
  warn_percent?: number;
  notify?: boolean;
  auto_continue?: boolean;
  snooze_limited?: boolean;
  fallback_model?: string | null;
  idle_compaction?: PlanUsageIdleCompaction;
  zai_site?: PlanUsageZaiSite;
  access?: Record<string, PlanUsageAccessValue>;
  sources?: YamlPlanUsageSource[];
  model_prices?: Record<string, YamlModelPriceOverride>;
}

export interface PlanUsageSourceConfig {
  id: string;
  kind: PlanUsageSourceKind;
  url: string;
  label: string | null;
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
  /** PAN-6058: the pinned account key per provider; null = automatic (reset-first) order. */
  preferredAccounts: { claude: string | null; codex: string | null };
  warnPercent: number;
  notify: boolean;
  autoContinue: boolean;
  snoozeLimited: boolean;
  /** Unset (null) means no fallback substitution ever; there is no default model (repo rule). */
  fallbackModel: string | null;
  idleCompaction: PlanUsageIdleCompaction;
  zaiSite: PlanUsageZaiSite;
  access: Readonly<Record<string, PlanUsageAccessValue>>;
  sources: readonly PlanUsageSourceConfig[];
  modelPrices: Readonly<Record<string, ModelPriceOverride>>;
}

export const PLAN_USAGE_REFRESH_MINUTES: readonly PlanUsageRefreshMinutes[] = [5, 15];
export const PLAN_USAGE_ZAI_SITES: readonly PlanUsageZaiSite[] = ['z.ai', 'bigmodel'];
export const PLAN_USAGE_MAX_SOURCES = 10;
const SOURCE_ID_PATTERN = /^[0-9a-f]{8}$/;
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
  zaiSite: 'z.ai',
  access: {},
  sources: [],
  preferredAccounts: { claude: null, codex: null },
  modelPrices: {},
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
      preferredAccounts: {
        claude: preferredKey(usage?.preferred_accounts?.claude, 'claude'),
        codex: preferredKey(usage?.preferred_accounts?.codex, 'codex'),
      },
      warnPercent: isPlanUsageWarnPercent(usage?.warn_percent) ? usage.warn_percent : DEFAULTS.warnPercent,
      notify: boolOr(usage?.notify, DEFAULTS.notify),
      autoContinue: boolOr(usage?.auto_continue, DEFAULTS.autoContinue),
      snoozeLimited: boolOr(usage?.snooze_limited, DEFAULTS.snoozeLimited),
      fallbackModel: isPlanUsageFallbackModel(usage?.fallback_model) ? usage.fallback_model : DEFAULTS.fallbackModel,
      idleCompaction: isPlanUsageIdleCompaction(usage?.idle_compaction) ? usage.idle_compaction : DEFAULTS.idleCompaction,
      zaiSite: isPlanUsageZaiSite(usage?.zai_site) ? usage.zai_site : DEFAULTS.zaiSite,
      access: readAccess(usage?.access),
      sources: readSources(usage?.sources),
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
