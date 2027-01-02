/**
 * PAN-8044 FR-7: every place that knows models agrees on them. A new model that is missing in one
 * place fails here with its id, its provider and that place, e.g.
 * `glm-5.4 (zai) is missing in: cost.ts`.
 */
import { describe, expect, it } from 'vitest';

import { MODELS_BY_PROVIDER } from '../../dashboard/frontend/src/components/Settings/modelCatalog.js';
import { sessionModels } from '../../dashboard/frontend/src/components/Settings/sessionModels.js';
import { ANTIGRAVITY_MODEL_IDS } from '../antigravity-models.js';
import { DEFAULT_PRICING, type ModelPricing } from '../cost.js';
import { MODEL_CAPABILITIES } from '../model-capabilities.js';
import { capabilityClassOf, MODEL_CAPABILITY_CLASSES } from '../model-capability-class.js';
import { MODEL_DEPRECATIONS } from '../model-deprecations.js';
import { getModelProvider } from '../model-fallback.js';
import { MODEL_PRESETS, PRESET_SETTINGS } from '../model-presets/presets.js';
import { RETIRED_MODELS } from '../model-retirements.js';
import { XAI_BETA_MODELS } from '../xai-model-access.js';
import { getProviderForModel, PROVIDERS } from '../providers.js';
import { getAvailableModels, getDefaultSettings } from '../settings.js';

/** Their models come from the installed tool or from the user's account. */
const DYNAMIC_PROVIDERS = new Set(['openrouter', 'opencode', 'opencode-go', 'ollama']);

const PRICE = 'cost.ts';
const PAGE = 'modelCatalog.ts';
const CAPABILITY = 'model-capabilities.ts';
const CLASS = 'model-capability-class.ts';
const SETTINGS = 'settings.ts getAvailableModels';

/** An id, or an id prefix that ends in `/`, that may be missing in one place. */
interface Exception { match: string; place: string; reason: string }

const EXCEPTIONS: readonly Exception[] = [
  { match: 'kimi-code/', place: PAGE, reason: 'the page lists the bare Kimi ids' },
  { match: 'kimi-code/', place: PRICE, reason: 'priced under the bare Kimi id' },
  { match: 'kimi-code/', place: SETTINGS, reason: 'the list holds the bare Kimi ids' },
  { match: 'grok/', place: PAGE, reason: 'listed only when the grok tool is installed and signed in' },
  { match: 'grok/', place: PRICE, reason: 'priced under the bare xAI id' },
  { match: 'muse-wonder-full-1.0', place: PRICE, reason: 'only on Meta plans, no price per token' },
  { match: 'qwen/qwen3.6-plus', place: PRICE, reason: 'no price row yet: a first row would reprice stored usage' },
  { match: 'mistral-large-latest', place: PRICE, reason: 'a first price row would set its stored usage to $0 (D-4)' },
  { match: 'mistral-small-latest', place: PRICE, reason: 'a first price row would set its stored usage to $0 (D-4)' },
  { match: 'gemini-3-flash-preview', place: PAGE, reason: 'runs on no harness, so the page never offers it' },
  { match: 'codestral-latest', place: CAPABILITY, reason: 'retired, and never had a capability row' },
  { match: 'llama-3.3-70b-versatile', place: CAPABILITY, reason: 'retired, and never had a capability row' },
  { match: 'llama-3.1-8b-instant', place: CAPABILITY, reason: 'retired, and never had a capability row' },
];

/** Prices per 1K tokens of the retired ids that have a row: input, cached input, output. */
const RETIRED_PRICES: Readonly<Record<string, readonly [number, number, number]>> = {
  'gemini-4-argon': [0.004, 0.0002, 0.02],
  'kimi-k2.5': [0.0006, 0.00006, 0.002],
  'kimi-k2.6': [0.0006, 0.00006, 0.002],
  'kimi-k2.7-code': [0.00095, 0.00019, 0.004],
};

/** D-4: a first price row for these ids would set the cost of their stored usage to $0. */
const NEVER_PRICED = ['grok-build-0.1', 'codestral-latest', 'mistral-large-latest', 'mistral-small-latest'];

/** The compared places as plain data, so that a test can take one id out of a copy. */
interface Places {
  /** Provider → `PROVIDERS.*.models`. */
  models: Record<string, string[]>;
  tiers: Record<string, string[]>;
  providerOf: (id: string) => string;
  fallbackProviderOf: (id: string) => string;
  capabilities: string[];
  classes: string[];
  /** A retired id without a class of its own takes the class of the successor it runs on. */
  classOfRetired: (id: string) => string | undefined;
  prices: Pick<ModelPricing, 'model' | 'inputPer1k' | 'cacheReadPer1k' | 'outputPer1k'>[];
  page: Record<string, string[]>;
  /** The lists of `getAvailableModels()`; it has none for some providers. */
  settings: Record<string, string[]>;
  presets: Record<string, string[]>;
  antigravity: string[];
  googleSessions: string[];
  deprecations: Record<string, string>;
  retired: string[];
}

function ids(record: Record<string, readonly string[]>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(record)
    .filter(([provider]) => !DYNAMIC_PROVIDERS.has(provider))
    .map(([provider, list]) => [provider, [...list]]));
}

/** A fresh copy of the real tables. */
function realPlaces(): Places {
  const settings = getDefaultSettings();
  for (const provider of Object.keys(PROVIDERS)) (settings.api_keys as Record<string, string>)[provider] = 'key';
  const attempt = (lookup: () => string) => { try { return lookup(); } catch { return 'no provider'; } };
  return {
    models: ids(Object.fromEntries(Object.entries(PROVIDERS).map(([name, provider]) => [name, provider.models]))),
    tiers: ids(Object.fromEntries(Object.entries(PROVIDERS).map(([name, provider]) =>
      [name, [...Object.values(provider.tierModels ?? {}), ...(provider.haikuModel ? [provider.haikuModel] : [])]]))),
    providerOf: (id) => attempt(() => getProviderForModel(id).name),
    fallbackProviderOf: (id) => attempt(() => getModelProvider(id)),
    capabilities: Object.keys(MODEL_CAPABILITIES),
    classes: Object.keys(MODEL_CAPABILITY_CLASSES),
    classOfRetired: capabilityClassOf,
    prices: DEFAULT_PRICING.map((row) => ({ ...row })),
    page: ids(Object.fromEntries(Object.entries(MODELS_BY_PROVIDER).map(([name, group]) => [name, group.models.map((model) => model.id)]))),
    settings: ids(getAvailableModels(settings)),
    presets: Object.fromEntries(MODEL_PRESETS.map((preset) => [preset.id, PRESET_SETTINGS
      .filter((setting) => setting.kind === 'model')
      .flatMap((setting) => {
        const value = preset.values[setting.path.join('.')];
        const set = value && 'set' in value ? value.set : [];
        return (Array.isArray(set) ? set.map((entry: { model: string }) => entry.model) : [String(set)]);
      })
      .filter((id) => !id.startsWith('workhorse:') && id !== 'parent')])),
    antigravity: Object.keys(ANTIGRAVITY_MODEL_IDS),
    googleSessions: sessionModels('google').map((model) => model.id),
    deprecations: { ...MODEL_DEPRECATIONS },
    retired: Object.keys(RETIRED_MODELS),
  };
}

/** Every disagreement between the places, one sentence each; `[]` when they agree. */
function disagreements(places: Places, exceptions: readonly Exception[] = EXCEPTIONS): string[] {
  const problems: string[] = [];
  const used = new Set<Exception>();
  const known = new Set(Object.values(places.models).flat());

  const reportMissing = (id: string, provider: string, missing: string[]) => {
    const left = missing.filter((place) => {
      const exception = exceptions.find((entry) => entry.place === place
        && (entry.match.endsWith('/') ? id.startsWith(entry.match) : id === entry.match));
      if (exception) used.add(exception);
      return !exception;
    });
    if (left.length > 0) problems.push(`${id} (${provider}) is missing in: ${left.join(', ')}`);
  };

  for (const [provider, models] of Object.entries(places.models)) {
    for (const id of models) {
      const missing: string[] = [];
      if (places.providerOf(id) !== provider) missing.push('providers.ts getProviderForModel');
      if (places.fallbackProviderOf(id) !== provider) missing.push('model-fallback.ts');
      if (!places.capabilities.includes(id)) missing.push(CAPABILITY);
      if (!places.classes.includes(id)) missing.push(CLASS);
      if (!places.prices.some((row) => row.model === id.replace(/\[[^\]]+\]$/, ''))) missing.push(PRICE);
      if (!places.page[provider]?.includes(id)) missing.push(PAGE);
      if (places.settings[provider] && !places.settings[provider].includes(id)) missing.push(SETTINGS);
      reportMissing(id, provider, missing);
    }
    for (const id of places.page[provider] ?? []) {
      if (!models.includes(id)) reportMissing(id, provider, ['providers.ts models']);
    }
    for (const id of places.tiers[provider] ?? []) {
      if (!models.includes(id)) problems.push(`${id} is a tier of ${provider} but not in its models`);
    }
  }
  for (const [preset, models] of Object.entries(places.presets)) {
    for (const id of models) if (!known.has(id)) problems.push(`${id} is set by the preset ${preset} but no provider lists it`);
  }

  const offered: Record<string, string[]> = {
    'providers.ts models': [...known],
    'providers.ts tiers': Object.values(places.tiers).flat(),
    [PAGE]: Object.values(places.page).flat(),
    'antigravity-models.ts': places.antigravity,
  };
  for (const [place, list] of Object.entries(offered)) {
    for (const id of new Set(list)) {
      if (Object.hasOwn(places.deprecations, id)) problems.push(`${id} is deprecated but still offered in: ${place}`);
    }
  }

  for (const id of places.retired) {
    const provider = places.providerOf(id);
    const successor = places.deprecations[id];
    if (!successor) { problems.push(`${id} (${provider}) is retired without a successor`); continue; }
    if (Object.hasOwn(places.deprecations, successor)) problems.push(`${successor}, the successor of ${id}, is itself deprecated`);
    if (!places.models[provider]?.includes(successor)) problems.push(`${successor}, the successor of ${id}, is not a model of ${provider}`);
    reportMissing(id, provider, [
      ...(places.capabilities.includes(id) ? [] : [CAPABILITY]),
      ...(places.classOfRetired(id) ? [] : [CLASS]),
    ]);
  }

  for (const id of places.googleSessions) {
    if (!places.antigravity.includes(id)) problems.push(`${id} (google) is missing in: antigravity-models.ts`);
  }

  for (const [id, [input, cached, output]] of Object.entries(RETIRED_PRICES)) {
    const row = places.prices.find((entry) => entry.model === id);
    if (row?.inputPer1k !== input || row.cacheReadPer1k !== cached || row.outputPer1k !== output) {
      problems.push(`${id} is retired, so its price row must not change`);
    }
  }
  for (const id of NEVER_PRICED) {
    if (places.prices.some((row) => row.model === id)) problems.push(`${id} must have no price row: it would set the cost of its stored usage to $0`);
  }

  for (const exception of exceptions) {
    if (!used.has(exception)) problems.push(`the exception for ${exception.match} in ${exception.place} no longer applies: remove it`);
  }
  return problems;
}

const without = (list: string[], id: string) => list.filter((entry) => entry !== id);

describe('the places that know models (PAN-8044)', () => {
  it('agree', () => {
    expect(disagreements(realPlaces())).toEqual([]);
  });

  it.each<[string, (places: Places) => void]>([
    ['providers.ts getProviderForModel', (p) => { const real = p.providerOf; p.providerOf = (id) => (id === 'glm-5.4' ? 'openrouter' : real(id)); }],
    ['model-fallback.ts', (p) => { const real = p.fallbackProviderOf; p.fallbackProviderOf = (id) => (id === 'glm-5.4' ? 'openrouter' : real(id)); }],
    ['model-capabilities.ts', (p) => { p.capabilities = without(p.capabilities, 'glm-5.4'); }],
    ['model-capability-class.ts', (p) => { p.classes = without(p.classes, 'glm-5.4'); }],
    ['cost.ts', (p) => { p.prices = p.prices.filter((row) => row.model !== 'glm-5.4'); }],
    ['modelCatalog.ts', (p) => { p.page['zai'] = without(p.page['zai']!, 'glm-5.4'); }],
    ['providers.ts models', (p) => { p.models['zai'] = without(p.models['zai']!, 'glm-5.4'); p.tiers['zai'] = without(p.tiers['zai']!, 'glm-5.4'); }],
  ])('names a model that is missing in %s', (place, remove) => {
    const places = realPlaces();
    remove(places);
    expect(disagreements(places)).toEqual([`glm-5.4 (zai) is missing in: ${place}`]);
  });

  it('says the access note of every beta model on the Settings page (PAN-8565)', () => {
    const notes = Object.fromEntries(MODELS_BY_PROVIDER['xai']!.models.flatMap((model) => (model.accessNote ? [[model.id, model.accessNote]] : [])));
    expect(notes).toEqual(XAI_BETA_MODELS);
  });

  it('names a model that is missing in the settings list, the Antigravity list or behind a preset', () => {
    const settings = realPlaces();
    settings.settings['kimi'] = without(settings.settings['kimi']!, 'k3.2-flash');
    expect(disagreements(settings)).toEqual(['k3.2-flash (kimi) is missing in: settings.ts getAvailableModels']);

    const antigravity = realPlaces();
    antigravity.antigravity = without(antigravity.antigravity, 'gemini-helium');
    expect(disagreements(antigravity)).toEqual(['gemini-helium (google) is missing in: antigravity-models.ts']);

    const preset = realPlaces();
    preset.presets['openai']!.push('gpt-0');
    expect(disagreements(preset)).toEqual(['gpt-0 is set by the preset openai but no provider lists it']);
  });

  it('names an exception that no longer applies', () => {
    const places = realPlaces();
    places.prices.push({ model: 'qwen/qwen3.6-plus', inputPer1k: 1, outputPer1k: 1 });
    expect(disagreements(places)).toEqual(['the exception for qwen/qwen3.6-plus in cost.ts no longer applies: remove it']);
  });

  it('refuses a deprecated id in a tier, a list, the page or the Antigravity list', () => {
    const places = realPlaces();
    places.tiers['google']!.push('gemini-4-argon');
    places.models['google']!.push('gemini-4-argon');
    places.page['google']!.push('gemini-4-argon');
    places.settings['google']!.push('gemini-4-argon');
    places.antigravity.push('gemini-4-argon');
    expect(disagreements(places)).toEqual([
      'gemini-4-argon is deprecated but still offered in: providers.ts models',
      'gemini-4-argon is deprecated but still offered in: providers.ts tiers',
      'gemini-4-argon is deprecated but still offered in: modelCatalog.ts',
      'gemini-4-argon is deprecated but still offered in: antigravity-models.ts',
    ]);
  });

  it('refuses a successor that is retired itself or belongs to another provider', () => {
    const chained = realPlaces();
    chained.deprecations['kimi-k2.5'] = 'kimi-k2.6';
    expect(disagreements(chained)).toEqual([
      'kimi-k2.6, the successor of kimi-k2.5, is itself deprecated',
      'kimi-k2.6, the successor of kimi-k2.5, is not a model of kimi',
    ]);

    const foreign = realPlaces();
    foreign.deprecations['grok-build-0.1'] = 'gpt-6.2-sol';
    expect(disagreements(foreign)).toEqual(['gpt-6.2-sol, the successor of grok-build-0.1, is not a model of xai']);
  });

  it.each(Object.keys(RETIRED_PRICES))('refuses a changed price of the retired %s', (id) => {
    const places = realPlaces();
    places.prices.find((row) => row.model === id)!.outputPer1k *= 2;
    expect(disagreements(places)).toEqual([`${id} is retired, so its price row must not change`]);
  });

  it.each(NEVER_PRICED)('refuses a first price row for %s', (id) => {
    const places = realPlaces();
    places.prices.push({ model: id, inputPer1k: 1, outputPer1k: 1 });
    expect(disagreements(places)).toContain(`${id} must have no price row: it would set the cost of its stored usage to $0`);
  });
});
