import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { buildMiniMaxFormData } from '../SettingsPage';
import { MODELS_BY_PROVIDER } from '../modelCatalog';
import { SETTINGS_NAV_ITEMS } from '../settingsPageConstants';
import type { SettingsConfig } from '../types';

const MINIMAX_DEFAULTS: SettingsConfig = {
  models: {
    providers: {
      anthropic: false,
      openai: false,
      google: false,
      minimax: true,
      zai: false,
      kimi: false,
      mimo: false,
      openrouter: false,
      nous: false,
      dashscope: false,
    },
    gemini_thinking_level: 3,
  },
  api_keys: {},
  tracker_keys: {},
};

// Deprecated model IDs that must not appear in the UI model catalog.
// When adding new deprecations, add them here too.
const DEPRECATED_MODEL_IDS = [
  'claude-opus-4-5',
  'claude-sonnet-4-5',
  'gpt-5.2-codex',
  'o3-deep-research',
  'gemini-3-pro-preview',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite-preview',
  'qwen3-max',
  'qwen3-coder-plus',
  'qwen3-plus',
  'kimi-k2',
  'glm-4.7',
  'glm-4.7-flash',
];

const SETTINGS_PAGE_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../SettingsPage.tsx'),
  'utf8',
);
const AUTOSAVE_PIPELINE_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../hooks/useAutosavePipeline.ts'),
  'utf8',
);
const CONVERSATION_SEARCH_HOOK_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../hooks/useConversationSearch.ts'),
  'utf8',
);
const CONVERSATION_SEARCH_SECTION_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../sections/ConversationSearchSection.tsx'),
  'utf8',
);
const PROVIDER_MANAGEMENT_SECTION_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../sections/ProviderManagementSection.tsx'),
  'utf8',
);
const TTS_CONFIGURATION_SECTION_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../sections/TtsConfigurationSection.tsx'),
  'utf8',
);
const REMOTE_SECTION_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../sections/RemoteSection.tsx'),
  'utf8',
);
const MEMORY_SECTION_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../sections/MemorySection.tsx'),
  'utf8',
);
const BACKGROUND_AI_SECTION_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../sections/BackgroundAiSection.tsx'),
  'utf8',
);
const EXPERIMENTAL_SECTION_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../sections/ExperimentalSection.tsx'),
  'utf8',
);

describe('SettingsPage role model routing panels', () => {
  it('renders WorkhorsePanel before RolesPanel and does not mount AgentCardsPanel', () => {
    const workhorseIndex = SETTINGS_PAGE_SOURCE.indexOf('<WorkhorsePanel />');
    const rolesIndex = SETTINGS_PAGE_SOURCE.indexOf('<RolesPanel />');

    expect(workhorseIndex).toBeGreaterThanOrEqual(0);
    expect(rolesIndex).toBeGreaterThan(workhorseIndex);
    expect(SETTINGS_PAGE_SOURCE).not.toContain('<AgentCardsPanel');
    expect(SETTINGS_PAGE_SOURCE).not.toContain("from './AgentCards'");
  });

  it('mounts the model presets above the workhorse panel and refreshes formData after a preset write', () => {
    const presetsIndex = SETTINGS_PAGE_SOURCE.indexOf('<ModelPresetsBar onPresetChanged={handlePresetChanged} beforePreview={flushAutosave} />');
    expect(presetsIndex).toBeGreaterThanOrEqual(0);
    expect(presetsIndex).toBeLessThan(SETTINGS_PAGE_SOURCE.indexOf('<WorkhorsePanel />'));
    // A preset writes config.yaml outside the autosave pipeline; a stale formData
    // would revert it on the next whole-document PUT (PAN-4400 D14).
    expect(SETTINGS_PAGE_SOURCE).toContain("queryClient.fetchQuery({ queryKey: ['settings'], queryFn: fetchSettings, staleTime: 0 })");
    expect(SETTINGS_PAGE_SOURCE).toContain('setFormData(fresh)');
  });

  it('includes the TTS sidebar item and settings section controls', () => {
    expect(SETTINGS_NAV_ITEMS).toContainEqual(expect.objectContaining({ id: 'tts', label: 'TTS' }));
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain("settingsPlaceProps('tts')");
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsConfigChange({ enabled:');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsConfigChange({ volume:');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsConfigChange({ rate:');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsConfigChange({ maxChars:');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsConfigChange({ dropInfoWhenFull:');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('<TtsSystemVoicePicker');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsConfigChange({ voice: voiceId })');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsConfigChange({ statusVoice: voiceId })');
  });

  it('includes advanced TTS voice map, muted sources, and template controls', () => {
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('fetchTtsVoices');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('TTS_EVENT_KEYS.map');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsVoiceMapChange(eventKey');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('ACTIVITY_SOURCE_OPTIONS.map');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsMutedSourceChange(source');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleAddTtsTemplate');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsTemplateChange(eventKey');
  });

  it('serializes all settings autosaves through one latest-snapshot queue', () => {
    expect(AUTOSAVE_PIPELINE_SOURCE).toContain('pendingSaveRef = useRef<AutosavePayload | null>(null)');
    expect(AUTOSAVE_PIPELINE_SOURCE).toContain('saveInFlightRef');
    expect(AUTOSAVE_PIPELINE_SOURCE).toContain('const drainSaveQueue = useCallback');
    expect(AUTOSAVE_PIPELINE_SOURCE).toContain('const scheduleAutosave = useCallback');
    expect(AUTOSAVE_PIPELINE_SOURCE).toContain('const flushAutosave = useCallback');
  });

  it('autosaves every control — no global Save/Reset buttons', () => {
    expect(SETTINGS_PAGE_SOURCE).toContain('status={saveStatus}');
    expect(SETTINGS_PAGE_SOURCE).not.toContain('onSave={');
    expect(SETTINGS_PAGE_SOURCE).not.toContain('onReset={');
    expect(SETTINGS_PAGE_SOURCE).not.toContain('hasChanges');
    // Draft-style handlers now persist through the autosave pipeline.
    expect(SETTINGS_PAGE_SOURCE).toContain('const applySettings = (next: SettingsConfig');
    expect(SETTINGS_PAGE_SOURCE).toContain('const applyVoiceSettings = (next: VoiceSettings');
    // Text-input handlers debounce; click handlers save immediately.
    expect(BACKGROUND_AI_SECTION_SOURCE).toContain('{ debounce: true }');
    // The retired models.overrides deprecation banner is gone (#4131).
    expect(SETTINGS_PAGE_SOURCE).not.toContain('Migrate now');
  });

  it('debounces high-frequency autosaves', () => {
    expect(AUTOSAVE_PIPELINE_SOURCE).toContain('const AUTOSAVE_DEBOUNCE_MS = 600');
    expect(AUTOSAVE_PIPELINE_SOURCE).toContain('saveDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)');
    expect(AUTOSAVE_PIPELINE_SOURCE).toContain('setTimeout(() => {');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsConfigChange({ volume: Number(e.target.value) }, { debounce: true })');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsConfigChange({ rate: Number(e.target.value) }, { debounce: true })');
    expect(TTS_CONFIGURATION_SECTION_SOURCE).toContain('handleTtsConfigChange({ maxChars: Number(e.target.value) }, { debounce: true })');
  });

  it('surfaces remote work-agent provisioning controls', () => {
    expect(SETTINGS_NAV_ITEMS).toContainEqual(expect.objectContaining({ id: 'remote', label: 'Remote' }));
    expect(REMOTE_SECTION_SOURCE).toContain("settingsPlaceProps('remote')");
    expect(REMOTE_SECTION_SOURCE).toContain('Resiliency tier');
    expect(REMOTE_SECTION_SOURCE).toContain('handleRemoteResiliencyTierChange');
    expect(REMOTE_SECTION_SOURCE).toContain('Max concurrent remote agents');
    expect(REMOTE_SECTION_SOURCE).toContain('handleRemoteMaxConcurrentAgentsChange');
  });

  it('surfaces conversation search controls', () => {
    expect(CONVERSATION_SEARCH_SECTION_SOURCE).toContain("settingsPlaceLabel('conversation-search')");
    expect(CONVERSATION_SEARCH_SECTION_SOURCE).toContain('aria-label="Toggle conversation search"');
    // cee57d395: conversation search uses the OpenAI key from Providers, and
    // the missing-key hint deep-links to that row.
    expect(CONVERSATION_SEARCH_SECTION_SOURCE).toContain('Using the OpenAI key from Providers');
    expect(CONVERSATION_SEARCH_SECTION_SOURCE).toContain("requestSettingsSection('provider-openai')");
    expect(CONVERSATION_SEARCH_SECTION_SOURCE).toContain('Last indexed:');
    expect(CONVERSATION_SEARCH_SECTION_SOURCE).toContain('Estimated reindex cost:');
    expect(CONVERSATION_SEARCH_SECTION_SOURCE).toContain('Estimate & reindex all conversations');
    // window.confirm was replaced by the confirm-modal + confirmationNonce flow
    // (reindex is a paid operation — server requires the nonce from the estimate).
    expect(SETTINGS_PAGE_SOURCE).toContain('confirmReindex');
    expect(CONVERSATION_SEARCH_HOOK_SOURCE).toContain('confirmationNonce');
  });

  it('surfaces memory settings, feature toggles, and environment override precedence', () => {
    expect(SETTINGS_NAV_ITEMS).toContainEqual(expect.objectContaining({ id: 'memory', label: 'Memory' }));
    expect(MEMORY_SECTION_SOURCE).toContain('OVERDECK_MEMORY_PROVIDER and OVERDECK_MEMORY_MODEL override these UI values');
    expect(MEMORY_SECTION_SOURCE).toContain('Extraction provider');
    expect(MEMORY_SECTION_SOURCE).toContain('Fallback provider');
    expect(MEMORY_SECTION_SOURCE).toContain('Daily cost cap');
    expect(MEMORY_SECTION_SOURCE).toContain('0 disables the cap');
    expect(MEMORY_SECTION_SOURCE).toContain('aria-label="Disable memory observations"');
    expect(MEMORY_SECTION_SOURCE).toContain('aria-label="Toggle prompt-time memory injection"');
    expect(MEMORY_SECTION_SOURCE).toContain('Rollup threshold');
    expect(MEMORY_SECTION_SOURCE).toContain('Sidebar refresh interval');
  });

  it('renders provider harness selects as clearable built-in defaults', () => {
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain("const providerHarness = formData.models.provider_harnesses?.[provider.id] ?? ''");
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain('const builtInHarness = formData.models.provider_default_harnesses?.[provider.id]');
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain('<ProviderLogo provider={provider.id}');
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain('<HarnessLogo harness={(providerHarness || builtInHarness) as Harness}');
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain('<ProviderLogo provider="openrouter"');
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain('formData.models.provider_harnesses?.openrouter || formData.models.provider_default_harnesses?.openrouter');
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain('<option value="">Default ({harnessLabel(builtInHarness)})</option>');
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain("value={formData.models.provider_harnesses?.openrouter ?? ''}");
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain("Default ({harnessLabel(formData.models.provider_default_harnesses?.openrouter ?? 'claude-code')})");
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).not.toContain('icon: Lightbulb');
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).not.toContain('<provider.icon');
  });

  it('deletes provider harness override keys when the Default option is selected', () => {
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain("if (harness === '')");
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain('delete nextProviderHarnesses[provider]');
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain('provider_harnesses: nextProviderHarnesses');
  });

  it('surfaces the RTK Bash compression toggle in experimental settings', () => {
    expect(EXPERIMENTAL_SECTION_SOURCE).toContain('RTK Bash compression');
    expect(EXPERIMENTAL_SECTION_SOURCE).toContain('aria-label="Enable RTK Bash compression"');
    expect(EXPERIMENTAL_SECTION_SOURCE).toContain('data-testid="experimental-rtk-toggle"');
    expect(EXPERIMENTAL_SECTION_SOURCE).toContain('handleRtkToggle(!formData.agents?.rtk?.enabled)');
  });

  it('surfaces the Streamdown renderer toggle in experimental settings', () => {
    expect(EXPERIMENTAL_SECTION_SOURCE).toContain('Streamdown renderer');
    expect(EXPERIMENTAL_SECTION_SOURCE).toContain('Render chat markdown with Streamdown — research preview');
    expect(EXPERIMENTAL_SECTION_SOURCE).toContain('aria-label="Render chat markdown with Streamdown"');
    expect(EXPERIMENTAL_SECTION_SOURCE).toContain('data-testid="experimental-streamdown-toggle"');
    expect(EXPERIMENTAL_SECTION_SOURCE).toContain('handleStreamdownToggle(!formData.experimental?.streamdownRenderer)');
  });

  it('surfaces the harness/model permutations toggle in provider settings', () => {
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain('Show all harness/model permutations');
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain('data-testid="show-harness-model-permutations-toggle"');
    expect(SETTINGS_PAGE_SOURCE).toContain('onHarnessModelPermutationsToggle={handleHarnessModelPermutationsToggle}');
    expect(PROVIDER_MANAGEMENT_SECTION_SOURCE).toContain('onHarnessModelPermutationsToggle(!formData.experimental?.showHarnessModelPermutations)');
  });
});

describe('MODELS_BY_PROVIDER', () => {
  it('contains no deprecated model IDs', () => {
    const allModelIds = Object.values(MODELS_BY_PROVIDER).flatMap(p => p.models.map(m => m.id));
    const found = DEPRECATED_MODEL_IDS.filter(dep => allModelIds.includes(dep as never));
    expect(found).toEqual([]);
  });
});


describe('buildMiniMaxFormData', () => {
  it('applies MiniMax providers without the retired models.overrides key', () => {
    const result = buildMiniMaxFormData(null, MINIMAX_DEFAULTS);
    expect(result.models.providers.minimax).toBe(true);
    expect(result.models.providers.anthropic).toBe(false);
    expect(result.models).not.toHaveProperty('overrides');
  });

  it('preserves existing conversations settings from formData', () => {
    const existing: SettingsConfig = {
      ...MINIMAX_DEFAULTS,
      conversations: { compaction_model: 'claude-haiku-4-5', manual_compact_mode: 'overdeck-native', rich_compaction: true },
    };
    const result = buildMiniMaxFormData(existing, MINIMAX_DEFAULTS);
    expect(result.conversations?.compaction_model).toBe('claude-haiku-4-5');
    expect(result.conversations?.manual_compact_mode).toBe('overdeck-native');
    expect(result.conversations?.rich_compaction).toBe(true);
  });

  it('preserves existing conversation search settings from formData', () => {
    const existing: SettingsConfig = {
      ...MINIMAX_DEFAULTS,
      conversationSearch: { enabled: true, provider: 'openai', model: 'text-embedding-3-large', apiKeyRef: 'OPENAI_SEARCH_KEY' },
    };
    const result = buildMiniMaxFormData(existing, MINIMAX_DEFAULTS);
    expect(result.conversationSearch).toEqual(existing.conversationSearch);
  });

  it('preserves existing tmux settings from formData', () => {
    const existing: SettingsConfig = {
      ...MINIMAX_DEFAULTS,
      tmux: { config_mode: 'inherit-user' },
    };
    const result = buildMiniMaxFormData(existing, MINIMAX_DEFAULTS);
    expect(result.tmux?.config_mode).toBe('inherit-user');
  });

  it('preserves existing memory settings from formData', () => {
    const existing: SettingsConfig = {
      ...MINIMAX_DEFAULTS,
      memory: { provider: 'cliproxy', model: 'gpt-4.1-nano', per_day_cost_cap_usd: 0 },
    };
    const result = buildMiniMaxFormData(existing, MINIMAX_DEFAULTS);
    expect(result.memory).toEqual({ provider: 'cliproxy', model: 'gpt-4.1-nano', per_day_cost_cap_usd: 0 });
  });

  it('preserves existing openrouter settings from formData', () => {
    const existing: SettingsConfig = {
      ...MINIMAX_DEFAULTS,
      openrouter: { favorites: ['qwen/qwq-32b'] },
    };
    const result = buildMiniMaxFormData(existing, MINIMAX_DEFAULTS);
    expect(result.openrouter?.favorites).toEqual(['qwen/qwq-32b']);
  });

  it('preserves existing TTS settings from formData', () => {
    const existing: SettingsConfig = {
      ...MINIMAX_DEFAULTS,
      tts: { enabled: true, volume: 0.6, rate: 1.2, maxChars: 200, dropInfoWhenFull: false },
    };
    const result = buildMiniMaxFormData(existing, MINIMAX_DEFAULTS);
    expect(result.tts).toEqual(existing.tts);
  });

  it('preserves existing agent settings from formData', () => {
    const existing: SettingsConfig = {
      ...MINIMAX_DEFAULTS,
      agents: { rtk: { enabled: true } },
    };
    const result = buildMiniMaxFormData(existing, MINIMAX_DEFAULTS);
    expect(result.agents?.rtk?.enabled).toBe(true);
  });

  it('preserves existing remote settings from formData', () => {
    const existing: SettingsConfig = {
      ...MINIMAX_DEFAULTS,
      remote: { resiliency_tier: 'durable', max_concurrent_agents: 5 },
    };
    const result = buildMiniMaxFormData(existing, MINIMAX_DEFAULTS);
    expect(result.remote).toEqual({ resiliency_tier: 'durable', max_concurrent_agents: 5 });
  });

  it('preserves gemini_thinking_level from formData, not from defaults', () => {
    const existing: SettingsConfig = {
      ...MINIMAX_DEFAULTS,
      models: { ...MINIMAX_DEFAULTS.models, gemini_thinking_level: 2 },
    };
    const defaults = { ...MINIMAX_DEFAULTS, models: { ...MINIMAX_DEFAULTS.models, gemini_thinking_level: 4 } };
    const result = buildMiniMaxFormData(existing, defaults);
    expect(result.models.gemini_thinking_level).toBe(2);
  });

  it('works correctly when formData is null', () => {
    const result = buildMiniMaxFormData(null, MINIMAX_DEFAULTS);
    expect(result.models.providers.minimax).toBe(true);
    expect(result.conversations).toEqual({});
    expect(result.tmux).toEqual({});
    expect(result.openrouter).toEqual({});
  });

  it('anthropic can be set to false — MiniMax preset sets anthropic=false', () => {
    // Regression: ProviderPanel previously hard-locked anthropic=true in the UI.
    // The backend (getMiniMaxDefaultsApi) and this preset both set anthropic=false.
    // This test verifies the SettingsConfig type allows anthropic=false and that
    // buildMiniMaxFormData correctly propagates it.
    const result = buildMiniMaxFormData(null, MINIMAX_DEFAULTS);
    expect(result.models.providers.anthropic).toBe(false);
    expect(result.models.providers.minimax).toBe(true);
  });

});
