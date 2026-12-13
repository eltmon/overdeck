/**
 * Model picker catalog, including installed OpenCode Go and Zen models, signed-in Grok Build
 * models, and "— Antigravity" rows for Google models when agy is installed with a credential.
 */
import { getHarnessBehavior } from '@overdeck/contracts';
import { GROK_BUILD_MODELS, type ModelId } from './settings.js';
import type { RuntimeName } from './runtimes/types.js';
import { MODEL_CAPABILITIES, MODEL_DEPRECATIONS } from './model-capabilities.js';
import { discoverOpenCodeModels } from './opencode-models.js';
import { resolveHarnessBinary } from './harness-binary.js';
import { readGrokSignIn } from './grok-sign-in.js';
import { readAntigravityAuthStatus } from './antigravity-auth.js';
import { isAntigravityModel, translateAntigravityModelId } from './antigravity-models.js';
import { readAntigravityServedModels, type AntigravityServedModels } from './antigravity-served-models.js';

type AvailableModel = {
  id: ModelId;
  name: string;
  costPer1MTokens: number;
  contextWindow?: number;
  /** Native catalog rows carry the harness required to launch that model ID. */
  harness?: RuntimeName;
  /** Effort levels the row's harness actually offers. */
  effortLevels?: readonly string[];
  /** Display name without any harness suffix — pickers compose row labels from it. */
  baseName?: string;
};
type AvailableModelsApi = Record<'anthropic' | 'openai' | 'google' | 'minimax' | 'zai' | 'kimi' | 'mimo' | 'openrouter' | 'nous' | 'dashscope' | 'meta' | 'opencode' | 'opencode-go' | 'grok', AvailableModel[]>;

function annotateKimiAvailableModel(modelId: string, entry: AvailableModel, effortLevels: readonly string[] | undefined): AvailableModel {
  if (modelId.startsWith('kimi-code/')) {
    return {
      ...entry,
      name: `${entry.name} — Kimi Code CLI`,
      baseName: entry.name,
      harness: 'kimi-code',
      effortLevels,
    };
  }
  return {
    ...entry,
    baseName: entry.name,
    harness: 'claude-code',
    effortLevels,
  };
}

export function getAvailableModelsApi(openCodeModels: readonly AvailableModel[] = [], grokModels: readonly AvailableModel[] = []): AvailableModelsApi {
  const result: AvailableModelsApi = {
    opencode: openCodeModels.filter((model) => model.id.startsWith('opencode/')),
    'opencode-go': openCodeModels.filter((model) => model.id.startsWith('opencode-go/')),
    grok: [...grokModels],
    anthropic: [],
    openai: [],
    google: [],
    minimax: [],
    zai: [],
    kimi: [],
    mimo: [],
    openrouter: [],
    nous: [],
    dashscope: [],
    meta: [],
  };

  for (const [modelId, capability] of Object.entries(MODEL_CAPABILITIES)) {
    // Retain historical capabilities, but expose only active selections.
    if (capability.displayName.includes('(deprecated)')) continue;
    if (modelId in MODEL_DEPRECATIONS) continue;
    const contextWindow = capability.contextWindow;
    const name = capability.displayName.replace(/\s*\(?[\d.]+[KM]\)?$/, '');
    const contextLabel = contextWindow === 1_048_576 ? '1M' : contextWindow === 262_144 ? '256K' : contextWindow >= 1_000_000 ? `${Number((contextWindow / 1_000_000).toFixed(3))}M` : `${Number((contextWindow / 1000).toFixed(3))}K`;
    const entry = { id: modelId as ModelId, name: `${name} (${contextLabel} context)`, contextWindow, effortLevels: capability.effortLevels, costPer1MTokens: capability.costPer1MTokens };
    const annotated = capability.provider === 'kimi' ? annotateKimiAvailableModel(modelId, entry, capability.effortLevels) : entry;
    switch (capability.provider) {
      case 'meta':
        result.meta.push({ ...entry, harness: 'muse', effortLevels: capability.effortLevels });
        break;
      case 'anthropic':
        result.anthropic.push(annotated);
        break;
      case 'openai':
        result.openai.push(annotated);
        break;
      case 'google':
        result.google.push(annotated);
        break;
      case 'kimi':
        result.kimi.push(annotated);
        break;
      case 'minimax':
        result.minimax.push(annotated);
        break;
      case 'zai':
        result.zai.push(annotated);
        break;
      case 'mimo':
        result.mimo.push(annotated);
        break;
      case 'openrouter':
        result.openrouter.push(annotated);
        break;
      case 'nous':
        result.nous.push(annotated);
        break;
      case 'dashscope':
        result.dashscope.push(annotated);
        break;
    }
  }

  // Order OpenAI models with latest family first: gpt-6.3-astra → 6.2-astra → 6.2-sol → 6-astra → 6.1-sol → 6.1-terra → 6-sol → 6-luna → 5.6-sol (current default) → 5.6-terra → 5.6-luna → 6-astra-law → 6-rosalind (domain models) → 5.5 → 5.4 → 5.3-codex → 5.2 → o-series → gpt-4o legacy.
  const openaiOrder: Record<string, number> = {
    'gpt-6.3-astra': 0, 'gpt-6.2-astra': 1, 'gpt-6.2-sol': 2,
    'gpt-6-astra': 3, 'gpt-6.1-sol': 4, 'gpt-6.1-terra': 5, 'gpt-6-sol': 6, 'gpt-6-luna': 7,
    'gpt-5.6-sol': 8, 'gpt-5.6-terra': 9, 'gpt-5.6-luna': 10, 'gpt-6-astra-law': 11, 'gpt-6-rosalind': 12,
    'gpt-5.5': 13, 'gpt-5.5-pro': 14,
    'gpt-5.4': 20, 'gpt-5.4-pro': 21, 'gpt-5.4-mini': 22,
    'gpt-5.3-codex': 30,
    'gpt-5.2': 40,
    'o3': 50, 'o4-mini': 51,
    'gpt-4o': 60, 'gpt-4o-mini': 61,
  };
  result.openai.sort((a, b) => (openaiOrder[a.id] ?? 99) - (openaiOrder[b.id] ?? 99));

  return result;
}

/** Grok Build models appear only when the grok CLI is installed and signed in (PAN-5078 D8). */
async function availableGrokModels(): Promise<AvailableModel[]> {
  try {
    if (!await resolveHarnessBinary('grok')) return [];
    if (!(await readGrokSignIn()).signedIn) return [];
  } catch (error) {
    console.warn('[settings] Grok Build availability check failed:', error instanceof Error ? error.message : String(error));
    return [];
  }
  return GROK_BUILD_MODELS.map((id) => {
    const capability = MODEL_CAPABILITIES[id];
    return {
      id,
      name: capability.displayName,
      baseName: capability.displayName,
      costPer1MTokens: capability.costPer1MTokens,
      contextWindow: capability.contextWindow,
      harness: 'grok',
      effortLevels: capability.effortLevels,
    };
  });
}

/**
 * A plain row turned into a "— Antigravity" row: name, base name and harness as before, plus
 * D7 effort levels narrowed to the intersection of the row's own capability levels, the
 * Antigravity harness's levels and (when known) the levels agy serves for this model.
 */
function toAntigravityRow(row: AvailableModel, served: AntigravityServedModels | null): AvailableModel {
  const harnessLevels: readonly string[] = getHarnessBehavior('antigravity').effortLevels ?? [];
  const servedLevels = served?.get(translateAntigravityModelId(row.id)) ?? [];
  // A row without capability levels gets the harness levels: [] would mean "no adjustable effort".
  const base = row.effortLevels ? row.effortLevels.filter((level) => harnessLevels.includes(level)) : [...harnessLevels];
  const narrowed = servedLevels.length > 0 ? harnessLevels.filter((level) => base.includes(level) && servedLevels.includes(level)) : base;
  return {
    ...row,
    name: `${row.baseName ?? row.name} — Antigravity`,
    baseName: row.baseName ?? row.name,
    harness: 'antigravity',
    effortLevels: narrowed.length > 0 ? narrowed : base,
  };
}

/**
 * "— Antigravity" rows per credential (PAN-5587 D13, PAN-6434, PAN-6468 D1, D2, D4, D5, D7).
 * With a Google sign-in, offered rows are exactly the Overdeck ids whose agy value is a base
 * id `agy models` served (both Google and the two Claude ids); a discovery failure (`null`)
 * means no Antigravity rows anywhere. With a Gemini API key or Agent Platform, agy reflects
 * its own sign-in, not Overdeck's resolved credential, so rows are the static Google ids only
 * and `agy models` is never run. Plain rows stay.
 */
async function antigravityRows(result: AvailableModelsApi): Promise<{ google: AvailableModel[]; anthropic: AvailableModel[] }> {
  const none = { google: [], anthropic: [] };
  let served: AntigravityServedModels | null = null;
  try {
    const bin = await resolveHarnessBinary('antigravity');
    if (!bin) return none;
    const status = await readAntigravityAuthStatus({ binaryPath: bin });
    if (!status.ready) return none;
    if (status.method === 'google-sign-in') {
      served = await readAntigravityServedModels({ binaryPath: bin });
      if (!served) {
        console.warn('[settings] Antigravity model discovery failed: agy models returned no models');
        return none;
      }
    }
  } catch (error) {
    console.warn('[settings] Antigravity availability check failed:', error instanceof Error ? error.message : String(error));
    return none;
  }
  // served === null here means the API-key / Agent Platform method: Google ids only (D1).
  const pick = (rows: readonly AvailableModel[], googleGroup: boolean) => rows
    .filter((row) => isAntigravityModel(row.id) && (served ? served.has(translateAntigravityModelId(row.id)) : googleGroup))
    .map((row) => toAntigravityRow(row, served));
  return { google: pick(result.google, true), anthropic: pick(result.anthropic, false) };
}

export async function getAvailableModelsWithOpenCodeApi(): Promise<AvailableModelsApi> {
  const [models, grokModels] = await Promise.all([
    discoverOpenCodeModels().catch((error) => {
      console.warn('[settings] OpenCode model discovery failed:', error instanceof Error ? error.message : String(error));
      return [];
    }),
    availableGrokModels(),
  ]);
  const result = getAvailableModelsApi(models, grokModels);
  const antigravity = await antigravityRows(result);
  result.google.push(...antigravity.google);
  result.anthropic.push(...antigravity.anthropic);
  return result;
}
