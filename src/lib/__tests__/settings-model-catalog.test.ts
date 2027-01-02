import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const availability = vi.hoisted(() => ({
  resolveHarnessBinary: vi.fn(async (): Promise<string | null> => null),
  readGrokSignIn: vi.fn(async () => ({ signedIn: false, reason: 'missing' as const })),
  discoverGrokCliModels: vi.fn(async (): Promise<Array<Record<string, unknown>>> => []),
  readAntigravityAuthStatus: vi.fn(async (): Promise<{ ready: boolean; method: 'google-sign-in' | 'gemini-api-key' | 'agent-platform' | null }> => ({ ready: false, method: null })),
  readAntigravityServedModels: vi.fn(async (): Promise<ReadonlyMap<string, readonly string[]> | null> => null),
}));
vi.mock('../harness-binary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../harness-binary.js')>()),
  resolveHarnessBinary: availability.resolveHarnessBinary,
}));
vi.mock('../grok-sign-in.js', () => ({ readGrokSignIn: availability.readGrokSignIn }));
vi.mock('../grok-cli-models.js', () => ({ discoverGrokCliModels: availability.discoverGrokCliModels, readGrokCliVersion: vi.fn(async () => null) }));
vi.mock('../antigravity-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../antigravity-auth.js')>()),
  readAntigravityAuthStatus: availability.readAntigravityAuthStatus,
}));
vi.mock('../antigravity-served-models.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../antigravity-served-models.js')>()),
  readAntigravityServedModels: availability.readAntigravityServedModels,
}));
vi.mock('../opencode-models.js', () => ({ discoverOpenCodeModels: vi.fn(async () => []) }));

import { getAvailableModelsApi, getAvailableModelsWithOpenCodeApi } from '../settings-model-catalog.js';
import { getAvailableModelsApi as compatibilityExport } from '../settings-api.js';

// Captured by executing the catalog functions from 7346a85bec0 before extraction.
const previousCatalog = JSON.parse(readFileSync(new URL('./fixtures/pre-opencode-model-catalog.json', import.meta.url), 'utf8'));
const fable52 = {
  id: 'claude-fable-5-2',
  name: 'Claude Fable 5.2 (1M context)',
  contextWindow: 1000000,
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  costPer1MTokens: 24,
};
const opus56 = {
  id: 'claude-opus-5-6',
  name: 'Claude Opus 5.6 (1M context)',
  contextWindow: 1000000,
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  costPer1MTokens: 12,
};
const opus55 = {
  id: 'claude-opus-5-5',
  name: 'Claude Opus 5.5 (1M context)',
  contextWindow: 1000000,
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  costPer1MTokens: 12,
};
const sonnet56 = {
  id: 'claude-sonnet-5-6',
  name: 'Claude Sonnet 5.6 (1M context)',
  contextWindow: 1000000,
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  costPer1MTokens: 6,
};
const sonnet55 = {
  id: 'claude-sonnet-5-5',
  name: 'Claude Sonnet 5.5 (1M context)',
  contextWindow: 1000000,
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  costPer1MTokens: 6,
};
const haiku55 = {
  id: 'claude-haiku-5-5',
  name: 'Claude Haiku 5.5 (1M context)',
  contextWindow: 1000000,
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  costPer1MTokens: 0.3,
};

// GPT-6 Sol/Luna (2026-09-22), GPT-6.1 Sol (2026-09-29), GPT-6.1 Terra (2026-10-26), and
// GPT-6 Rosalind / GPT-6 Astra for Law (2026-11-02), and GPT-6.2 Astra / Sol (2026-11-18) are additions after the fixture was captured, and GPT-6.3 Astra (2026-12-11).
const gpt6Additions = [
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol (272K context)', contextWindow: 272000, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], costPer1MTokens: 6 },
  { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra (272K context)', contextWindow: 272000, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], costPer1MTokens: 3 },
  { id: 'gpt-6-luna', name: 'GPT-6 Luna (272K context)', contextWindow: 272000, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], costPer1MTokens: 0.3 },
  { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra (272K context)', contextWindow: 272000, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], costPer1MTokens: 24 },
  { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra (272K context)', contextWindow: 272000, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], costPer1MTokens: 24 },
  { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol (272K context)', contextWindow: 272000, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], costPer1MTokens: 6 },
  { id: 'gpt-6-sol', name: 'GPT-6 Sol (272K context)', contextWindow: 272000, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], costPer1MTokens: 6 },
  { id: 'gpt-6-astra-law', name: 'GPT-6 Astra for Law (272K context)', contextWindow: 272000, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], costPer1MTokens: 30 },
  { id: 'gpt-6-rosalind', name: 'GPT-6 Rosalind (272K context)', contextWindow: 272000, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], costPer1MTokens: 45 },
];
const gpt6AdditionIds = new Set(gpt6Additions.map((model) => model.id));
// Muse Wonder (2026-10-12) is an addition after the fixture was captured.
const museWonderId = 'muse-wonder-1.0';
// Muse Ember (2026-11-09) is an addition after the fixture was captured.
const museEmberId = 'muse-ember-1.0';
// Muse Wonder Full (operator addition, issue comment 2026-11-10) is an addition after the fixture was captured.
const museWonderFullId = 'muse-wonder-full-1.0';
// Gemini 4 Neon, Carbon and Hydrogen (November 2026) are additions after the fixture was captured.
const geminiNeon = {
  id: 'gemini-4-neon',
  name: 'Gemini 4 Neon (1M context)',
  contextWindow: 1048576,
  effortLevels: ['low', 'medium', 'high', 'xhigh'],
  costPer1MTokens: 9,
};
const geminiCarbon = {
  id: 'gemini-4-carbon',
  name: 'Gemini 4 Carbon (1M context)',
  contextWindow: 1048576,
  effortLevels: ['low', 'medium', 'high'],
  costPer1MTokens: 12,
};
const geminiHydrogen = {
  id: 'gemini-4-hydrogen',
  name: 'Gemini 4 Hydrogen (1M context)',
  contextWindow: 1048576,
  effortLevels: ['low', 'medium', 'high', 'xhigh'],
  costPer1MTokens: 4.5,
};
// Kimi K3.1 Pro / K3.1 Pro Highspeed (2026-10-23) are additions after the fixture was captured.
const kimiK31AdditionIds = new Set(['k3.1-pro', 'k3.1-pro-highspeed', 'kimi-code/k3.1-pro', 'kimi-code/k3.1-pro-highspeed']);
// MiMo V2.5 Pro / V2.5 were retired 2026-10-21; the V2.6 series replaces them (PAN-4825).
const mimoV26Ids = ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'];
// MiniMax M3.1 Flash is an addition after the fixture was captured (PAN-4825).
const minimaxM31FlashId = 'MiniMax-M3.1-Flash';
// Gemini 3.6 Flash and the GA id for 3.1 Flash Lite are additions after the fixture was captured (PAN-4827).
const gemini36FlashId = 'gemini-3.6-flash';
const gemini31FlashLiteId = 'gemini-3.1-flash-lite';
// GLM-5.3 Flash / FlashX are additions after the fixture was captured (PAN-4827).
const glm53FlashIds = ['glm-5.3-flash', 'glm-5.3-flashx'];
// Meta's reasoning docs list max for muse-spark-1.3 but not for -contributor (PAN-4825).
const RETIRED_KIMI_IDS = ['kimi-k2.7-code', 'kimi-k2.6', 'kimi-k2.5', 'K2.6-code-preview'];
const expectedPreviousCatalog = {
  ...previousCatalog,
  mimo: [],
  // GPT-5.6 Sol and Terra need an API key, and Sol's promotional price has ended (PAN-8044).
  openai: previousCatalog.openai.map((model: { id: string; name: string; costPer1MTokens: number }) => {
    if (!/^gpt-5\.6-(sol|terra)/.test(model.id)) return model;
    return { ...model, name: model.name.replace(' (', ', API key, billed by use ('), costPer1MTokens: model.id.includes('sol') ? 17.5 : model.costPer1MTokens };
  }),
  meta: previousCatalog.meta.map((model: { id: string }) => (model.id === 'muse-spark-1.3' ? { ...model, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] } : model)),
  // The Kimi CLI now serves kimi-for-coding as K2.8 Preview (1M, low/high/max) and names the highspeed alias K2.7 Code Highspeed (PAN-4825).
  // Kimi K2 is retired, and the K3 and K2.x names say when they end (PAN-8044).
  kimi: previousCatalog.kimi.filter((model: { id: string }) => !RETIRED_KIMI_IDS.includes(model.id)).map((model: { id: string; name: string; baseName: string }) => {
    if (model.id === 'kimi-code/kimi-for-coding') {
      return { ...model, name: 'Kimi K2.8 Preview, ends 2027-01-12 (1M context) — Kimi Code CLI', baseName: 'Kimi K2.8 Preview, ends 2027-01-12 (1M context)', contextWindow: 1048576, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] };
    }
    if (model.id === 'kimi-code/kimi-for-coding-highspeed') {
      return { ...model, name: 'Kimi K2.7 Code Highspeed, ends 2027-01-12 (256K context) — Kimi Code CLI', baseName: 'Kimi K2.7 Code Highspeed, ends 2027-01-12 (256K context)' };
    }
    return { ...model, name: model.name.replace('Kimi K3', 'Kimi K3, retiring soon'), baseName: model.baseName.replace('Kimi K3', 'Kimi K3, retiring soon') };
  }),
  // gemini-3.1-flash-lite-preview retired to the GA id; gemini-3.8-flash and gemini-3-flash-preview
  // move off their launch-era placeholder rates to the official prices (PAN-4827).
  google: previousCatalog.google
    .filter((model: { id: string }) => model.id !== 'gemini-3.1-flash-lite-preview')
    .map((model: { id: string; costPer1MTokens: number }) => {
      if (model.id === 'gemini-3.8-flash') return { ...model, costPer1MTokens: 2.25 };
      if (model.id === 'gemini-3-flash-preview') return { ...model, costPer1MTokens: 1.75 };
      return model;
    }),
  // qwen3-max, qwen3-coder-plus and qwen3-plus retired 2026-10-10 (dead or never-real DashScope ids);
  // qwen3.7-max, qwen3.8-flash and qwen3.8-max move off their $0 placeholders, and qwen3.8-max's
  // context window corrects from 1,048,576 to the documented 1,000,000 (PAN-4827).
  dashscope: previousCatalog.dashscope
    .filter((model: { id: string }) => !['qwen3-max', 'qwen3-coder-plus', 'qwen3-plus'].includes(model.id))
    .map((model: { id: string; costPer1MTokens: number; contextWindow: number }) => {
      if (model.id === 'qwen3.7-max') return { ...model, costPer1MTokens: 5 };
      if (model.id === 'qwen3.8-flash') return { ...model, costPer1MTokens: 0.31 };
      if (model.id === 'qwen3.8-max') return { ...model, costPer1MTokens: 4, contextWindow: 1000000 };
      return model;
    }),
};

// The December 2026 models are additions after the fixture was captured (PAN-8044).
const december2026Ids = new Set(['gemini-helium', 'k3.2-flash', 'glm-5.4', 'MiniMax-M4', 'MiniMax-M4-Highspeed', 'qwen4-max', 'muse-ember-1.1']);

function withoutOpus55<T extends { anthropic: Array<{ id: string }>; openai: Array<{ id: string }>; google: Array<{ id: string }>; meta: Array<{ id: string }>; kimi: Array<{ id: string }>; mimo: Array<{ id: string }>; minimax: Array<{ id: string }>; zai: Array<{ id: string }>; dashscope: Array<{ id: string }> }>(catalog: T): T {
  return {
    ...catalog,
    anthropic: catalog.anthropic.filter((model) => ![fable52.id, opus56.id, opus55.id, sonnet56.id, sonnet55.id, haiku55.id].includes(model.id)),
    openai: catalog.openai.filter((model) => !gpt6AdditionIds.has(model.id)),
    google: catalog.google.filter((model) => ![geminiNeon.id, geminiCarbon.id, geminiHydrogen.id, gemini36FlashId, gemini31FlashLiteId].includes(model.id) && !december2026Ids.has(model.id)),
    meta: catalog.meta.filter((model) => model.id !== museWonderId && model.id !== museEmberId && model.id !== museWonderFullId && !december2026Ids.has(model.id)),
    kimi: catalog.kimi.filter((model) => !kimiK31AdditionIds.has(model.id) && !december2026Ids.has(model.id)),
    mimo: catalog.mimo.filter((model) => !mimoV26Ids.includes(model.id)),
    minimax: catalog.minimax.filter((model) => model.id !== minimaxM31FlashId && !december2026Ids.has(model.id)),
    zai: catalog.zai.filter((model) => !glm53FlashIds.includes(model.id) && !december2026Ids.has(model.id)),
    dashscope: catalog.dashscope.filter((model) => !december2026Ids.has(model.id)),
  };
}

describe('model catalog no-loss audit', () => {
  it('preserves every previous provider, ordered model, display name, price and effort field', () => {
    const { opencode, 'opencode-go': go, grok, custom, ...existing } = getAvailableModelsApi();
    expect(existing.anthropic[0]).toEqual(fable52);
    expect(existing.anthropic.findIndex((model) => model.id === fable52.id)).toBeLessThan(existing.anthropic.findIndex((model) => model.id === 'claude-fable-5-1'));
    expect(existing.anthropic.find((model) => model.id === opus56.id)).toEqual(opus56);
    expect(existing.anthropic.find((model) => model.id === opus55.id)).toEqual(opus55);
    expect(existing.anthropic.findIndex((model) => model.id === opus56.id)).toBeLessThan(existing.anthropic.findIndex((model) => model.id === opus55.id));
    expect(existing.anthropic.find((model) => model.id === sonnet56.id)).toEqual(sonnet56);
    expect(existing.anthropic.find((model) => model.id === sonnet55.id)).toEqual(sonnet55);
    expect(existing.anthropic.findIndex((model) => model.id === sonnet56.id)).toBeLessThan(existing.anthropic.findIndex((model) => model.id === sonnet55.id));
    expect(existing.anthropic.findIndex((model) => model.id === sonnet55.id)).toBeLessThan(existing.anthropic.findIndex((model) => model.id === 'claude-sonnet-5'));
    expect(existing.anthropic.find((model) => model.id === haiku55.id)).toEqual(haiku55);
    expect(existing.anthropic.findIndex((model) => model.id === haiku55.id)).toBeLessThan(existing.anthropic.findIndex((model) => model.id === 'claude-haiku-4-5'));
    expect(existing.openai.slice(0, 8).map((model) => model.id)).toEqual(['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol']);
    expect(existing.openai.filter((model) => gpt6AdditionIds.has(model.id))).toEqual(gpt6Additions);
    expect(existing.google.slice(0, 3)).toEqual([geminiNeon, geminiCarbon, geminiHydrogen]);
    expect(withoutOpus55(existing)).toEqual(expectedPreviousCatalog);
    expect(opencode).toEqual([]);
    expect(go).toEqual([]);
    expect(grok).toEqual([]);
    expect(custom).toEqual([]);
    expect(compatibilityExport).toBe(getAvailableModelsApi);
  });

  it('registers K3.1 Pro and K3.1 Pro Highspeed under the Claude Code and Kimi Code CLI harnesses', () => {
    const { kimi } = getAvailableModelsApi();
    const k31Pro = kimi.find((model) => model.id === 'k3.1-pro');
    const k31ProHighspeed = kimi.find((model) => model.id === 'k3.1-pro-highspeed');
    const k31ProNative = kimi.find((model) => model.id === 'kimi-code/k3.1-pro');
    const k31ProHighspeedNative = kimi.find((model) => model.id === 'kimi-code/k3.1-pro-highspeed');
    expect(k31Pro?.harness).toBe('claude-code');
    expect(k31Pro?.baseName).toBe('Kimi K3.1 Pro (1M context)');
    expect(k31ProHighspeed?.harness).toBe('claude-code');
    expect(k31ProNative?.harness).toBe('kimi-code');
    expect(k31ProHighspeedNative?.harness).toBe('kimi-code');
  });

  it('lists MiniMax M3.1 Flash with its 1M context label', () => {
    expect(getAvailableModelsApi().minimax.find((model) => model.id === minimaxM31FlashId)?.name).toBe('MiniMax M3.1 Flash (1M context)');
  });

  it('lists exactly the MiMo V2.6 series and no retired V2.5 id', () => {
    expect(getAvailableModelsApi().mimo.map((model) => model.id)).toEqual(mimoV26Ids);
  });

  it('adds native Go and Zen rows without changing the previous catalog', () => {
    const zen = { id: 'opencode/kimi-k3' as const, name: 'Kimi K3', costPer1MTokens: 3, harness: 'opencode' as const };
    const go = { ...zen, id: 'opencode-go/kimi-k3' as const };
    const { opencode, 'opencode-go': goModels, grok: _grok, custom: _custom, ...existing } = getAvailableModelsApi([zen, go]);
    expect(opencode).toEqual([zen]);
    expect(goModels).toEqual([go]);
    expect(existing.anthropic.find((model) => model.id === fable52.id)).toEqual(fable52);
    expect(existing.anthropic.find((model) => model.id === opus56.id)).toEqual(opus56);
    expect(existing.anthropic.find((model) => model.id === opus55.id)).toEqual(opus55);
    expect(existing.anthropic.find((model) => model.id === sonnet56.id)).toEqual(sonnet56);
    expect(existing.anthropic.find((model) => model.id === sonnet55.id)).toEqual(sonnet55);
    expect(existing.anthropic.find((model) => model.id === haiku55.id)).toEqual(haiku55);
    expect(withoutOpus55(existing)).toEqual(expectedPreviousCatalog);
  });
});

describe('Grok Build picker availability (PAN-5078)', () => {
  beforeEach(() => {
    availability.resolveHarnessBinary.mockReset();
    availability.readGrokSignIn.mockReset();
  });

  it('lists the four Grok Build models when grok is installed and signed in', async () => {
    availability.resolveHarnessBinary.mockResolvedValue('/home/test/.grok/bin/grok');
    availability.readGrokSignIn.mockResolvedValue({ signedIn: true, reason: 'ok' });
    const { grok } = await getAvailableModelsWithOpenCodeApi();
    expect(grok.map((model) => model.id)).toEqual(['grok/grok-4.7', 'grok/grok-4.7-build-fast', 'grok/grok-4.6', 'grok/grok-4.5']);
    expect(grok.every((model) => model.harness === 'grok')).toBe(true);
    expect(grok[2]).toMatchObject({ name: 'Grok 4.6', effortLevels: ['low', 'medium', 'high', 'xhigh'] });
  });

  it('adds a model the CLI offers and Overdeck does not know, under the CLI name (PAN-8565)', async () => {
    availability.resolveHarnessBinary.mockResolvedValue('/home/test/.grok/bin/grok');
    availability.readGrokSignIn.mockResolvedValue({ signedIn: true, reason: 'ok' });
    availability.discoverGrokCliModels.mockResolvedValueOnce([
      { id: 'grok-4.6', name: 'Grok 4.6' },
      { id: 'grok-next', name: 'Grok Next (beta)', contextWindow: 576000, effortLevels: ['low', 'high', 'max'] },
      { id: 'claude-opus-5-6', name: 'Claude Opus 5.6' },
    ]);

    const { grok } = await getAvailableModelsWithOpenCodeApi();

    expect(grok.map((model) => model.id)).toEqual(['grok/grok-4.7', 'grok/grok-4.7-build-fast', 'grok/grok-4.6', 'grok/grok-4.5', 'grok/grok-next', 'grok/claude-opus-5-6']);
    // Another vendor's model says which route it takes.
    expect(grok.at(-1)).toMatchObject({ name: 'Claude Opus 5.6 — Grok Build', baseName: 'Claude Opus 5.6' });
    expect(grok.at(-2)).toMatchObject({ name: 'Grok Next (beta)', harness: 'grok', costPer1MTokens: null, contextWindow: 576000, effortLevels: ['low', 'high', 'max'] });
  });

  it('lists no Gemini model of the CLI, and keeps its Claude and GPT models (PAN-8580)', async () => {
    availability.resolveHarnessBinary.mockResolvedValue('/home/test/.grok/bin/grok');
    availability.readGrokSignIn.mockResolvedValue({ signedIn: true, reason: 'ok' });
    availability.discoverGrokCliModels.mockResolvedValueOnce([
      { id: 'claude-opus-5-6', name: 'Claude Opus 5.6' },
      { id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
      { id: 'gemini-3-flash', name: 'Gemini 3 Flash' },
    ]);

    const models = await getAvailableModelsWithOpenCodeApi();

    expect(models.grok.map((model) => model.id).slice(4)).toEqual(['grok/claude-opus-5-6', 'grok/gpt-6.2-sol']);
    expect(Object.values(models).flat().filter((model) => model.id.startsWith('grok/gemini'))).toEqual([]);
  });

  it('lists none when grok is not installed', async () => {
    availability.resolveHarnessBinary.mockResolvedValue(null);
    availability.readGrokSignIn.mockResolvedValue({ signedIn: true, reason: 'ok' });
    expect((await getAvailableModelsWithOpenCodeApi()).grok).toEqual([]);
  });

  it('lists none when grok is signed out', async () => {
    availability.resolveHarnessBinary.mockResolvedValue('/home/test/.grok/bin/grok');
    availability.readGrokSignIn.mockResolvedValue({ signedIn: false, reason: 'expired' });
    expect((await getAvailableModelsWithOpenCodeApi()).grok).toEqual([]);
  });
});

describe('Antigravity picker rows (PAN-5587 D13)', () => {
  beforeEach(() => {
    availability.resolveHarnessBinary.mockReset();
    availability.readGrokSignIn.mockReset();
    availability.readAntigravityAuthStatus.mockReset();
    availability.readGrokSignIn.mockResolvedValue({ signedIn: false, reason: 'missing' });
  });

  const antigravityRowsOf = (google: ReadonlyArray<{ harness?: string }>) => google.filter((row) => row.harness === 'antigravity');

  it('adds one "— Antigravity" row per Antigravity model when agy is installed and a credential is ready', async () => {
    availability.resolveHarnessBinary.mockImplementation(async (harness?: unknown) => (harness === 'antigravity' ? '/home/test/.local/bin/agy' : null));
    availability.readAntigravityAuthStatus.mockResolvedValue({ ready: true, method: 'gemini-api-key' });
    const { google } = await getAvailableModelsWithOpenCodeApi();
    const rows = antigravityRowsOf(google);
    expect(rows.map((row) => row.id).sort()).toEqual(['gemini-3.1-pro-preview', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-helium']);
    expect(rows.every((row) => row.name.endsWith(' — Antigravity'))).toBe(true);
    expect(rows.find((row) => row.id === 'gemini-4-carbon')).toMatchObject({ harness: 'antigravity', effortLevels: ['low', 'medium', 'high'] });
    // PAN-7431: Gemini runs only on Antigravity, so Google has no other rows.
    expect(google).toEqual(rows);
  });

  it('gives a row without capability levels the Antigravity harness levels, never []', async () => {
    availability.resolveHarnessBinary.mockResolvedValue('/home/test/.local/bin/agy');
    availability.readAntigravityAuthStatus.mockResolvedValue({ ready: true, method: 'gemini-api-key' });
    const { google } = await getAvailableModelsWithOpenCodeApi();
    for (const row of antigravityRowsOf(google)) expect(row.effortLevels?.length ?? 0).toBeGreaterThan(0);
    expect(antigravityRowsOf(google).find((row) => row.id === 'gemini-3.8-flash')).toMatchObject({
      effortLevels: ['low', 'medium', 'high', 'xhigh'],
    });
  });

  it.each([
    ['agy is not installed', null, { ready: true, method: 'gemini-api-key' as const }],
    ['no credential is ready', '/home/test/.local/bin/agy', { ready: false, method: null }],
  ])('keeps the seven Antigravity rows, and only them, when %s (PAN-7431)', async (_name, binary, status) => {
    availability.resolveHarnessBinary.mockResolvedValue(binary);
    availability.readAntigravityAuthStatus.mockResolvedValue(status);
    const { google, anthropic } = await getAvailableModelsWithOpenCodeApi();
    expect(google.map((row) => row.id).sort()).toEqual(['gemini-3.1-pro-preview', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-helium']);
    expect(google.every((row) => row.harness === 'antigravity')).toBe(true);
    expect(antigravityRowsOf(anthropic)).toEqual([]);
  });
});

describe('Antigravity picker rows, Google sign-in (PAN-6468 D1, D2, D4, D5, D7)', () => {
  const AGY = '/home/test/.local/bin/agy';

  /** PRD finding 1/2: the served map for the eight base ids in agy's own Google sign-in. */
  const FINDING_1_SERVED = new Map([
    ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
    ['gemini-4-carbon', ['low', 'medium', 'high']],
    ['gemini-4-hydrogen', ['low', 'medium', 'high', 'xhigh']],
    ['gemini-pro-orchestrator-neon', []],
    ['gemini-pro-orchestrator', []],
    ['gemini-pro-orchestrator-argon', []],
    ['claude-opus-5-5', ['low', 'medium', 'high']],
    ['claude-sonnet-5-5', ['low', 'medium', 'high']],
  ]);

  beforeEach(() => {
    availability.resolveHarnessBinary.mockReset();
    availability.readGrokSignIn.mockReset();
    availability.readAntigravityAuthStatus.mockReset();
    availability.readAntigravityServedModels.mockReset();
    availability.readGrokSignIn.mockResolvedValue({ signedIn: false, reason: 'missing' });
    availability.resolveHarnessBinary.mockImplementation(async (harness?: unknown) => (harness === 'antigravity' ? AGY : null));
  });

  const antigravityOf = (rows: ReadonlyArray<{ harness?: string }>) => rows.filter((row) => row.harness === 'antigravity');

  it('offers exactly neon, carbon and hydrogen in google, and the two Claude ids in anthropic (ac1)', async () => {
    availability.readAntigravityAuthStatus.mockResolvedValue({ ready: true, method: 'google-sign-in' });
    availability.readAntigravityServedModels.mockResolvedValue(FINDING_1_SERVED);
    const { google, anthropic } = await getAvailableModelsWithOpenCodeApi();

    expect(antigravityOf(google).map((row) => row.id).sort()).toEqual(['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon']);
    expect(antigravityOf(anthropic).map((row) => row.id).sort()).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
    expect(antigravityOf(google).every((row) => row.name.endsWith(' — Antigravity'))).toBe(true);
    expect(antigravityOf(anthropic).every((row) => row.name.endsWith(' — Antigravity'))).toBe(true);

    // Not served in sign-in mode: no Antigravity row for the flash/pro models.
    expect(antigravityOf(google).some((row) => row.id === 'gemini-3.1-pro-preview')).toBe(false);
    // Google has no plain rows (PAN-7431); Claude keeps its own.
    expect(google).toHaveLength(3);
    expect(anthropic.some((row) => row.id === 'claude-opus-5-5' && row.harness === undefined)).toBe(true);
  });

  it('narrows effort levels to what agy serves (ac2)', async () => {
    availability.readAntigravityAuthStatus.mockResolvedValue({ ready: true, method: 'google-sign-in' });
    availability.readAntigravityServedModels.mockResolvedValue(FINDING_1_SERVED);
    const { google, anthropic } = await getAvailableModelsWithOpenCodeApi();

    expect(antigravityOf(google).find((row) => row.id === 'gemini-4-carbon')).toMatchObject({ effortLevels: ['low', 'medium', 'high'] });
    expect(antigravityOf(anthropic).find((row) => row.id === 'claude-opus-5-5')).toMatchObject({ effortLevels: ['low', 'medium', 'high'] });
    expect(antigravityOf(google).find((row) => row.id === 'gemini-4-neon')).toMatchObject({ effortLevels: ['low', 'medium', 'high', 'xhigh'] });
  });

  it('keeps the seven Google rows and never calls readAntigravityServedModels for the API-key method (ac3)', async () => {
    availability.readAntigravityAuthStatus.mockResolvedValue({ ready: true, method: 'gemini-api-key' });
    const { google, anthropic } = await getAvailableModelsWithOpenCodeApi();

    expect(antigravityOf(google).map((row) => row.id).sort()).toEqual(['gemini-3.1-pro-preview', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-helium']);
    expect(antigravityOf(anthropic)).toEqual([]);
    expect(availability.readAntigravityServedModels).not.toHaveBeenCalled();
  });

  it('keeps the seven Google rows and adds no Claude rows when discovery returns null (PAN-7431)', async () => {
    availability.readAntigravityAuthStatus.mockResolvedValue({ ready: true, method: 'google-sign-in' });
    availability.readAntigravityServedModels.mockResolvedValue(null);
    const { google, anthropic } = await getAvailableModelsWithOpenCodeApi();

    expect(google).toHaveLength(7);
    expect(antigravityOf(google)).toHaveLength(7);
    expect(antigravityOf(anthropic)).toEqual([]);
    expect(anthropic.some((row) => row.id === 'claude-opus-5-5')).toBe(true);
  });
});
