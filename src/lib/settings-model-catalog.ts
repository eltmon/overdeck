/**
 * Model picker catalog, including installed OpenCode Go and Zen models, signed-in Grok Build
 * models, the models of custom gateways, and "— Antigravity" rows. Google models have no other rows: Gemini runs only there (PAN-7431).
 */
import { getHarnessBehavior } from '@overdeck/contracts';
import { GROK_BUILD_MODELS, type ModelId } from './settings.js';
import type { RuntimeName } from './runtimes/types.js';
import { MODEL_CAPABILITIES, MODEL_DEPRECATIONS } from './model-capabilities.js';
import { loadConfigNoMigration } from './config-yaml.js';
import { NO_GATEWAYS, type NormalizedGateways } from './config-yaml/gateways.js';
import { gatewayPickerRows, readyGatewayRows, startGatewayDiscoveries, type GatewayPickerRow } from './fleet/gateway-catalog.js';
import { discoverOpenCodeModels } from './opencode-models.js';
import { discoverGrokCliModels, readGrokCliVersion } from './grok-cli-models.js';
import { googleHarnessRefusal } from './harness-policy.js';
import { resolveHarnessBinary } from './harness-binary.js';
import { readGrokSignIn } from './grok-sign-in.js';
import { readAntigravityAuthStatus } from './antigravity-auth.js';
import { isAntigravityModel, translateAntigravityModelId } from './antigravity-models.js';
import { readAntigravityServedModels, type AntigravityServedModels } from './antigravity-served-models.js';

type AvailableModel = {
  id: ModelId;
  name: string;
  /** Null = unknown; only a custom gateway's model can have no price (PAN-8204). */
  costPer1MTokens: number | null;
  contextWindow?: number;
  /** Native catalog rows carry the harness required to launch that model ID. */
  harness?: RuntimeName;
  /** Effort levels the row's harness actually offers. */
  effortLevels?: readonly string[];
  /** Display name without any harness suffix — pickers compose row labels from it. */
  baseName?: string;
};
type AvailableModelsApi = Record<'anthropic' | 'openai' | 'google' | 'minimax' | 'zai' | 'kimi' | 'mimo' | 'openrouter' | 'nous' | 'dashscope' | 'meta' | 'opencode' | 'opencode-go' | 'grok' | 'custom', AvailableModel[]>;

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
    custom: [],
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

  // The tier defaults first, then the latest family first; domain models, then retired ids, last.
  const openaiOrder: Record<string, number> = {
    'gpt-6.2-sol': 0, 'gpt-6.1-terra': 1, 'gpt-6-luna': 2,
    'gpt-6.3-astra': 3, 'gpt-6.2-astra': 4, 'gpt-6-astra': 5, 'gpt-6.1-sol': 6, 'gpt-6-sol': 7,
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
  let binary: string | null;
  try {
    binary = await resolveHarnessBinary('grok');
    if (!binary) return [];
    if (!(await readGrokSignIn(undefined, undefined, await readGrokCliVersion(binary))).signedIn) return [];
  } catch (error) {
    console.warn('[settings] Grok Build availability check failed:', error instanceof Error ? error.message : String(error));
    return [];
  }
  const known: AvailableModel[] = GROK_BUILD_MODELS.map((id) => {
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
  // PAN-8565: a model the CLI offers and Overdeck does not know is selectable under the CLI's own name.
  const unknown = (await discoverGrokCliModels(binary))
    .filter((model) => !(GROK_BUILD_MODELS as readonly string[]).includes(`grok/${model.id}`))
    // PAN-8580: the policy says which of the CLI's models Grok Build may run; Gemini is not one.
    .filter((model) => !googleHarnessRefusal('grok', `grok/${model.id}`));
  return [...known, ...unknown.map((model): AvailableModel => ({
    id: `grok/${model.id}` as ModelId,
    // A 2.x CLI also offers other vendors' models. The suffix keeps them apart from that vendor's own rows.
    name: model.id.includes('grok') ? model.name : `${model.name} — Grok Build`,
    baseName: model.name,
    costPer1MTokens: null,
    contextWindow: model.contextWindow,
    harness: 'grok',
    effortLevels: model.effortLevels,
  }))];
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

/** What `agy models` serves with a Google sign-in, or null: no agy, no sign-in, another credential, or a failed discovery. */
async function signedInServedModels(): Promise<AntigravityServedModels | null> {
  try {
    const bin = await resolveHarnessBinary('antigravity');
    if (!bin) return null;
    // With a Gemini API key or Agent Platform, agy reflects its own sign-in, not Overdeck's credential (PAN-6468 D1).
    if ((await readAntigravityAuthStatus({ binaryPath: bin })).method !== 'google-sign-in') return null;
    const served = await readAntigravityServedModels({ binaryPath: bin });
    if (!served) console.warn('[settings] Antigravity model discovery failed: agy models returned no models');
    return served;
  } catch (error) {
    console.warn('[settings] Antigravity availability check failed:', error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * "— Antigravity" rows (PAN-5587 D13, PAN-6468 D1, D2, D4, D5, D7, PAN-7431 WI-4).
 * With a Google sign-in and a served list, the rows are exactly the Overdeck ids whose agy
 * value `agy models` served, for Google and the two Claude ids. Otherwise Google keeps all
 * the ids Antigravity can serve, so the operator can pick one and the start names what is
 * missing (agy or a sign-in), and Claude gets none.
 */
async function antigravityRows(result: AvailableModelsApi): Promise<{ google: AvailableModel[]; anthropic: AvailableModel[] }> {
  const served = await signedInServedModels();
  const pick = (rows: readonly AvailableModel[]) => rows
    .filter((row) => isAntigravityModel(row.id) && (!served || served.has(translateAntigravityModelId(row.id))))
    .map((row) => toAntigravityRow(row, served));
  return { google: pick(result.google), anthropic: served ? pick(result.anthropic) : [] };
}

/** The custom gateways (PAN-8204). Their models carry no harness: the policy says which ones run them. */
async function customGateways(): Promise<NormalizedGateways> {
  try {
    return (await loadConfigNoMigration()).config.customGateways ?? NO_GATEWAYS;
  } catch (error) {
    console.warn('[settings] custom gateway models failed:', error instanceof Error ? error.message : String(error));
    return NO_GATEWAYS;
  }
}

function withGatewayRows(models: AvailableModelsApi, rows: readonly GatewayPickerRow[]): AvailableModelsApi {
  return { ...models, custom: rows.map((row) => ({ ...row, id: row.id as ModelId })) };
}

/** Every list but the one of the custom gateways. */
async function modelsWithoutGateways(): Promise<AvailableModelsApi> {
  const [models, grokModels] = await Promise.all([
    discoverOpenCodeModels().catch((error) => {
      console.warn('[settings] OpenCode model discovery failed:', error instanceof Error ? error.message : String(error));
      return [];
    }),
    availableGrokModels(),
  ]);
  const result = getAvailableModelsApi(models, grokModels);
  const antigravity = await antigravityRows(result);
  result.google = antigravity.google;
  result.anthropic.push(...antigravity.anthropic);
  return result;
}

/** All models, after every gateway has answered or its time is over. */
export async function getAvailableModelsWithOpenCodeApi(): Promise<AvailableModelsApi> {
  const [models, rows] = await Promise.all([modelsWithoutGateways(), customGateways().then((gateways) => gatewayPickerRows(gateways))]);
  return withGatewayRows(models, rows);
}

/** The models that are known without waiting for a gateway (PAN-8267). */
export async function getReadyModelsApi(): Promise<{ models: AvailableModelsApi; gatewaysPending: boolean }> {
  const gateways = await customGateways();
  startGatewayDiscoveries(gateways);
  const models = await modelsWithoutGateways();
  // Read last, and rows and `pending` together, so that no discovery ends unseen between two steps.
  const { rows, pending } = readyGatewayRows(gateways);
  return { models: withGatewayRows(models, rows), gatewaysPending: pending };
}
