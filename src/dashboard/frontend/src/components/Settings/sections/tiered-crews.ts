import type { EffortLevel } from '@overdeck/contracts';
import { MODELS_BY_PROVIDER, type ModelDef } from '../modelCatalog';
import { checkTierFitness, type TierFitnessWarning } from '../../../../../../lib/agents/tier-fitness.js';
import { capabilityClassOf } from '../../../../../../lib/model-capability-class.js';
import { CONFIGURABLE_PROVIDER_SET } from '../../../../../../lib/configurable-providers.js';
import { MODEL_CAPABILITY_CLASSES } from '../../../../../../lib/model-capability-class.js';
import { launchModelId } from '../../../../../../lib/model-retirements.js';
import type {
  Harness,
  ModelId,
  SettingsConfig,
  TieredExecutionConfig,
  WorkhorsesConfig,
  WorkhorseSlot,
  XBriefDifficulty,
  XBriefItemKind,
} from '../types';

// PAN-4191: a crew model may be a `workhorse:<slot>` ref, resolved through the
// same workhorse slots roles.* use. The form keeps the ref (it is what gets
// saved); cost, harness, fitness and labels read the resolved model.
export const WORKHORSE_SLOT_IDS: readonly WorkhorseSlot[] = ['expensive', 'mid', 'cheap'];

export function isWorkhorseModelRef(model: string): boolean {
  return model.startsWith('workhorse:');
}

/** The model a saved ref runs: the workhorse slot's model, and for a retired model its successor (PAN-8044). */
export function resolveWorkhorseModel(model: ModelId, workhorses: WorkhorsesConfig | undefined): ModelId {
  if (!isWorkhorseModelRef(model)) return launchModelId(model);
  return launchModelId(workhorses?.[model.slice('workhorse:'.length) as WorkhorseSlot] ?? model);
}

/** roles.work's effective model: the ref (default workhorse:mid) resolved, the max-weight entry of a mix. */
export function effectiveWorkModel(settings: Pick<SettingsConfig, 'roles' | 'workhorses'>): ModelId {
  const configured: unknown = settings.roles?.work?.model ?? 'workhorse:mid';
  const ref = Array.isArray(configured)
    ? (configured as Array<{ model: string; weight: number }>).reduce((best, entry) => entry.weight > best.weight ? entry : best).model
    : configured as string;
  return resolveWorkhorseModel(ref, settings.workhorses);
}

function refAsModel<T extends { model: ModelId; modelRef?: string }>(entry: T): T {
  const { modelRef, ...rest } = entry;
  return { ...rest, model: modelRef ?? entry.model } as T;
}

/**
 * PAN-4191: the server returns each tier's dereffed `model` beside its
 * `modelRef`. The form edits the ref, so put it back into `model`: a save then
 * writes the ref, and picking a literal model replaces it.
 */
export function withRefsAsModels(config: TieredExecutionConfig): TieredExecutionConfig {
  return {
    ...config,
    tiers: Object.fromEntries(Object.entries(config.tiers ?? {}).map(([name, tier]) => [name, {
      ...refAsModel(tier),
      ...(tier.distribution ? { distribution: tier.distribution.map(refAsModel) } : {}),
    }])),
    ...(config.supervisor ? { supervisor: refAsModel(config.supervisor) } : {}),
  };
}

export const DIFFICULTIES: readonly XBriefDifficulty[] = ['trivial', 'simple', 'medium', 'complex', 'expert'];

export interface CrewEntry {
  model: ModelId;
  harness: Harness;
  weight: number;
}

export interface Crew {
  /** Form-only identity. Tier names are derived from assignments on save. */
  id: string;
  model: ModelId;
  harness: Harness;
  distribution?: CrewEntry[];
  /** PAN-4257: reasoning effort this crew launches its agents at. Unset = inherit. */
  effort?: EffortLevel;
}

export type CrewAssignments = Partial<Record<XBriefDifficulty, string>>;
export type CrewKindOverrides = Partial<Record<XBriefItemKind, string>>;
export type CrewRest = Omit<TieredExecutionConfig, 'tiers' | 'by_kind' | 'byKind' | 'difficultyToTier'> & {
  by_kind: CrewKindOverrides;
};

function sortedDifficulties(difficulties: readonly XBriefDifficulty[]): XBriefDifficulty[] {
  const wanted = new Set(difficulties);
  return DIFFICULTIES.filter((difficulty) => wanted.has(difficulty));
}

function sortedDistribution(entries: readonly CrewEntry[]): CrewEntry[] {
  return [...entries].sort((left, right) =>
    left.model.localeCompare(right.model)
    || left.harness.localeCompare(right.harness)
    || left.weight - right.weight,
  );
}

function staffingKey(crew: Omit<Crew, 'id'>): string {
  const effortPart = crew.effort ?? '';
  if (!crew.distribution) return `single:${crew.model}:${crew.harness}:${effortPart}`;
  return `mix:${effortPart}:${JSON.stringify(sortedDistribution(crew.distribution))}`;
}

export function deriveTierName(difficulties: readonly XBriefDifficulty[]): string {
  return sortedDifficulties(difficulties).join('-');
}

export function importCrews(config: TieredExecutionConfig): {
  crews: Crew[];
  assign: CrewAssignments;
  rest: CrewRest;
} {
  const crews: Crew[] = [];
  const crewByStaffing = new Map<string, Crew>();
  const sourceTierToCrew = new Map<string, string>();
  const assign: CrewAssignments = {};

  for (const [tierName, tier] of Object.entries(config.tiers ?? {})) {
    const staffing = {
      model: tier.model,
      harness: tier.harness,
      distribution: tier.distribution ? sortedDistribution(tier.distribution) : undefined,
      effort: tier.effort,
    };
    const key = staffingKey(staffing);
    let crew = crewByStaffing.get(key);
    if (!crew) {
      crew = { id: tierName, ...staffing };
      crewByStaffing.set(key, crew);
      crews.push(crew);
    }
    sourceTierToCrew.set(tierName, crew.id);
    for (const difficulty of sortedDifficulties(tier.difficulties ?? [])) assign[difficulty] = crew.id;
  }

  const byKind = config.by_kind ?? config.byKind ?? {};
  const crewByKind: CrewKindOverrides = {};
  for (const [kind, tierName] of Object.entries(byKind)) {
    const crewId = tierName ? sourceTierToCrew.get(tierName) : undefined;
    if (crewId) crewByKind[kind as XBriefItemKind] = crewId;
  }

  const { tiers: _tiers, by_kind: _byKind, byKind: _byKindAlias, difficultyToTier: _difficultyToTier, ...rest } = config;
  return { crews, assign, rest: { ...rest, by_kind: crewByKind } };
}

export function serializeCrews(
  crews: readonly Crew[],
  assign: CrewAssignments,
  rest: CrewRest,
): TieredExecutionConfig {
  const tiers: TieredExecutionConfig['tiers'] = {};
  const crewToTier = new Map<string, string>();
  const kindsByCrew = new Map<string, XBriefItemKind[]>();

  for (const [kind, crewId] of Object.entries(rest.by_kind)) {
    if (!crewId) continue;
    const kinds = kindsByCrew.get(crewId) ?? [];
    kinds.push(kind as XBriefItemKind);
    kindsByCrew.set(crewId, kinds);
  }

  for (const crew of crews) {
    const difficulties = DIFFICULTIES.filter((difficulty) => assign[difficulty] === crew.id);
    const kinds = kindsByCrew.get(crew.id) ?? [];
    if (difficulties.length === 0) {
      if (kinds.length > 0) throw new Error(`Move or remove ${kinds.sort().join(', ')} kind overrides before unassigning this crew's final difficulty.`);
      continue;
    }
    const tierName = deriveTierName(difficulties);
    crewToTier.set(crew.id, tierName);

    const distribution = crew.distribution ? sortedDistribution(crew.distribution) : undefined;
    const representative = distribution?.reduce<CrewEntry | undefined>(
      (current, entry) => !current || entry.weight > current.weight ? entry : current,
      undefined,
    );
    tiers[tierName] = {
      model: representative?.model ?? crew.model,
      harness: representative?.harness ?? crew.harness,
      difficulties,
      ...(distribution ? { distribution } : {}),
      ...(crew.effort ? { effort: crew.effort } : {}),
    };
  }

  const by_kind: Partial<Record<XBriefItemKind, string>> = {};
  for (const [kind, crewId] of Object.entries(rest.by_kind)) {
    const tierName = crewId ? crewToTier.get(crewId) : undefined;
    if (tierName) by_kind[kind as XBriefItemKind] = tierName;
  }
  const { by_kind: _crewByKind, ...configRest } = rest;
  return { ...configRest, tiers, by_kind };
}

/**
 * PAN-4674: remove a crew in one write. The heir takes the crew's difficulties
 * and its kind overrides. With no heir (`null`) the crew must own no
 * difficulty, and its kind overrides are cleared so those kinds route by
 * difficulty again.
 */
export function removeCrew(
  crews: readonly Crew[],
  assign: CrewAssignments,
  byKind: CrewKindOverrides,
  crewId: string,
  heirId: string | null,
): { crews: Crew[]; assign: CrewAssignments; byKind: CrewKindOverrides } {
  const nextAssign: CrewAssignments = { ...assign };
  for (const difficulty of DIFFICULTIES) {
    if (nextAssign[difficulty] !== crewId) continue;
    if (heirId === null) throw new Error(`Choose a crew to take ${difficulty} before removing this crew.`);
    nextAssign[difficulty] = heirId;
  }
  const nextByKind: CrewKindOverrides = {};
  for (const [kind, id] of Object.entries(byKind) as Array<[XBriefItemKind, string | undefined]>) {
    if (!id) continue;
    if (id !== crewId) nextByKind[kind] = id;
    else if (heirId !== null) nextByKind[kind] = heirId;
  }
  return { crews: crews.filter((crew) => crew.id !== crewId), assign: nextAssign, byKind: nextByKind };
}

function modelDefinition(modelId: ModelId, catalog = MODELS_BY_PROVIDER): ModelDef | undefined {
  return Object.values(catalog).flatMap((provider) => provider.models).find((model) => model.id === modelId);
}

export function crewLabel(crew: Crew, catalog = MODELS_BY_PROVIDER, workhorses?: WorkhorsesConfig): string {
  if (crew.distribution) return `${crew.distribution.length}-model mix`;
  const resolved = resolveWorkhorseModel(crew.model, workhorses);
  const name = modelDefinition(resolved, catalog)?.name ?? resolved;
  return isWorkhorseModelRef(crew.model) ? `${crew.model} → ${name}` : name;
}

export function blendedCost(crew: Crew, catalog = MODELS_BY_PROVIDER, workhorses?: WorkhorsesConfig): number | null {
  const entries = crew.distribution ?? [{ model: crew.model, harness: crew.harness, weight: 100 }];
  let weightedCost = 0;
  let knownWeight = 0;
  for (const entry of entries) {
    const cost = modelDefinition(resolveWorkhorseModel(entry.model, workhorses), catalog)?.costPer1MTokens;
    if (cost == null) continue;
    weightedCost += cost * entry.weight;
    knownWeight += entry.weight;
  }
  return knownWeight === 0 ? null : weightedCost / knownWeight;
}

function catalogProviderOf(modelId: ModelId): string | undefined {
  return Object.entries(MODELS_BY_PROVIDER).find(([, definition]) =>
    definition.models.some((model) => model.id === modelId),
  )?.[0];
}

const ALL_HARNESSES: Harness[] = ['claude-code', 'pi', 'ohmypi', 'codex', 'acp', 'kimi-code', 'opencode', 'muse', 'prime-agent', 'grok', 'antigravity'];

function isGoogleModel(modelId: ModelId, workhorses?: WorkhorsesConfig): boolean {
  return catalogProviderOf(resolveWorkhorseModel(modelId, workhorses)) === 'google';
}

/** The harnesses a crew or supervisor may pick for `modelId`: only Antigravity for Google (PAN-7431), else all. */
export function harnessChoices(modelId: ModelId, workhorses?: WorkhorsesConfig): Harness[] {
  return isGoogleModel(modelId, workhorses) ? ['antigravity'] : ALL_HARNESSES;
}

/** The harness after a model pick: the current one, unless the pick moves to or away from Google (PAN-7431). */
export function harnessForPickedModel(modelId: ModelId, previous: { model: ModelId; harness: Harness }, settings: Parameters<typeof providerDefaultHarness>[1]): Harness {
  return isGoogleModel(modelId, settings.workhorses) || isGoogleModel(previous.model, settings.workhorses)
    ? providerDefaultHarness(modelId, settings)
    : previous.harness;
}

export function providerDefaultHarness(modelId: ModelId, settings: Pick<SettingsConfig, 'models'> & Partial<Pick<SettingsConfig, 'workhorses'>>): Harness {
  const resolved = resolveWorkhorseModel(modelId, settings.workhorses);
  const provider = catalogProviderOf(resolved);
  // PAN-7431: the only harness that runs Gemini, also when another one is still saved.
  if (provider === 'google') return 'antigravity';
  const configured = provider
    ? settings.models.provider_harnesses?.[provider as keyof typeof settings.models.provider_harnesses]
    : undefined;
  if (configured) return configured;

  // Keep this fallback aligned with src/lib/providers.ts getBuiltInDefaultHarness.
  if (provider === 'anthropic') return 'claude-code';
  if (provider === 'openai') return 'codex';
  return 'pi';
}

function yamlScalar(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return /^[a-zA-Z0-9._/-]+$/.test(value) ? value : JSON.stringify(value);
  return String(value);
}

function yamlLines(value: unknown, indent: number): string[] {
  const prefix = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${prefix}[]`];
    return value.flatMap((entry) => {
      if (entry && typeof entry === 'object') {
        const [first, ...rest] = yamlLines(entry, indent + 2);
        return [`${prefix}- ${first.trimStart()}`, ...rest];
      }
      return [`${prefix}- ${yamlScalar(entry)}`];
    });
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return [`${prefix}{}`];
    return entries.flatMap(([key, entry]) => {
      if (entry && typeof entry === 'object') return [`${prefix}${key}:`, ...yamlLines(entry, indent + 2)];
      return [`${prefix}${key}: ${yamlScalar(entry)}`];
    });
  }
  return [`${prefix}${yamlScalar(value)}`];
}


/** PAN-3842: fitness warnings for the current (unsaved) draft. Frontend
 * context: catalog = MODELS_BY_PROVIDER, provider = catalog group key,
 * enabled providers = settings.models.providers. */
export function tierFitnessWarnings(
  rawConfig: TieredExecutionConfig,
  settings: Pick<SettingsConfig, 'models' | 'workhorses'>,
  catalog = MODELS_BY_PROVIDER,
): TierFitnessWarning[] {
  // PAN-4191: judge the models the tiers launch, not their workhorse refs.
  const resolve = <T extends { model: ModelId }>(entry: T): T => ({ ...entry, model: resolveWorkhorseModel(entry.model, settings.workhorses) });
  const config: TieredExecutionConfig = {
    ...rawConfig,
    tiers: Object.fromEntries(Object.entries(rawConfig.tiers).map(([name, tier]) => [name, {
      ...resolve(tier),
      ...(tier.distribution ? { distribution: tier.distribution.map(resolve) } : {}),
    }])),
    ...(rawConfig.supervisor ? { supervisor: resolve(rawConfig.supervisor) } : {}),
  };
  // PAN-3842 F-4: MODELS_BY_PROVIDER's groq/cerebras/mistral groups list only
  // the current ids, so models the server knows — mistral-large-latest, the
  // retired llama-3.3-70b-versatile — appear only in the class table and would
  // be reported "not in the model catalog" by Settings alone. Union in the
  // shared class table, whose completeness against the real catalog is
  // enforced by the FR-1 test, so both surfaces agree on what exists.
  const knownModelIds = new Set([
    ...Object.values(catalog).flatMap((provider) => provider.models.map((model) => model.id as string)),
    ...Object.keys(MODEL_CAPABILITY_CLASSES),
  ]);
  const providerOf = (model: string) => Object.entries(catalog).find(([, provider]) => provider.models.some((candidate) => candidate.id === model))?.[0];
  const enabledProviders = new Set(Object.entries(settings.models.providers).filter(([, on]) => on).map(([name]) => name));
  return checkTierFitness(config, { knownModelIds, classOf: capabilityClassOf, providerOf, enabledProviders, configurableProviders: CONFIGURABLE_PROVIDER_SET });
}

export function renderYamlPreview(config: TieredExecutionConfig): string {
  return ['tiered_execution:', ...yamlLines(config, 2)].join('\n');
}
