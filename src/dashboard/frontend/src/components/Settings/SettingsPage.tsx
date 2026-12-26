import { useState, useEffect, useMemo, useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Loader2,
} from 'lucide-react';
import { SettingsConfig, type VoiceHardwareSettings, type VoiceSettings } from './types';
import { initialSettingsSection, subscribeSettingsSection } from '../../lib/settingsSection';
import { useUIPreferences } from '../../hooks/useUIPreferences';
import { useDiffPreferences } from '../../hooks/useDiffPreferences';
import { useCodexAuthStatus } from '../../hooks/useCodexAuthStatus';
import { DesktopSettingsSection } from './DesktopSettingsSection';
import { WorkhorsePanel } from './WorkhorsePanel';
import { ModelPresetsBar } from './ModelPresetsBar';
import { RolesPanel } from './RolesPanel';
import { VoiceSettingsSection } from './sections/VoiceSettingsSection';
import { AutoSettleOnMergeRow } from './sections/AutoSettleOnMergeRow';
import { ConversationSearchSection } from './sections/ConversationSearchSection';
import { ConversationSettingsSection } from './sections/ConversationSettingsSection';
import { PROVIDER_ROW_ID_PREFIX, ProviderManagementSection, type ProviderFocusRequest } from './sections/ProviderManagementSection';
import { PermissionsSection } from './sections/PermissionsSection';
import { SecuritySection } from './sections/SecuritySection';
import { AgentIsolationSection } from './sections/AgentIsolationSection';
import { ComputerUseSection } from './sections/ComputerUseSection';
import { HarnessesSection } from './sections/HarnessesSection';
import { CurrencySection } from './sections/CurrencySection';
import { NetworkSection } from './sections/NetworkSection';
import { UsageSection } from './sections/UsageSection';
import { TieredExecutionSection } from './sections/TieredExecutionSection';
import { SwarmSettingsSection } from './sections/SwarmSettingsSection';
import { CloisterSection } from './sections/CloisterSection';
import { CloseOutSection } from './sections/CloseOutSection';
import { MergeTrainBatchingSection } from './sections/MergeTrainBatchingSection';
import { SessionVaultSection } from './sections/SessionVaultSection';
import { AnywhereSection } from './sections/AnywhereSection';
import { RemoteSection } from './sections/RemoteSection';
import { AccessTokensSection } from './sections/AccessTokensSection';
import { MemorySection } from './sections/MemorySection';
import { BackgroundAiSection } from './sections/BackgroundAiSection';
import { TerminalSection } from './sections/TerminalSection';
import { BrowserSection } from './sections/BrowserSection';
import { TtsConfigurationSection } from './sections/TtsConfigurationSection';
import { TTS_CONTROL_CHANGED_EVENT } from '../tts/ttsControlModel';
import { TrackerKeysSection } from './sections/TrackerKeysSection';
import { GitHubIdentitiesSection } from './sections/GitHubIdentitiesSection';
import { AppearanceSection } from './sections/AppearanceSection';
import { DiffSection } from './sections/DiffSection';
import { MaintenanceSection } from './sections/MaintenanceSection';
import { TelemetrySection } from './sections/TelemetrySection';
import { ExperimentalSection } from './sections/ExperimentalSection';
import { MODELS_BY_PROVIDER, type OpenRouterFavoriteModel } from './modelCatalog';
import {
  SettingsLayout,
  SettingsHeader,
  SettingsSidebarNav,
} from './primitives';
import { useAutosavePipeline } from './hooks/useAutosavePipeline';
import { useConversationSearch } from './hooks/useConversationSearch';
import { useJevSettings } from './hooks/useJevSettings';
import { type CloisterConfig, type OpenRouterCatalogResponse, type SaveSettingsResponse } from './SettingsPage.types';
import { loadVoiceHardwareSettings, normalizeVoiceSettings, VOICE_HARDWARE_STORAGE_KEY } from './voiceSettingsDefaults';
import { SETTINGS_NAV_ITEMS } from './settingsPageConstants';

export { buildMiniMaxFormData } from './miniMaxFormData';

async function fetchOpenRouterCatalog(): Promise<OpenRouterCatalogResponse | null> {
  try {
    const res = await fetch('/api/settings/openrouter/models');
    if (!res.ok) return null;
    return res.json();
  } catch {
    return null;
  }
}

// API Functions

// A failed gate fetch bricks the whole Settings page, so include the HTTP
// status and the server's own error message — a bare "Failed to fetch
// settings" gives the user (and us) nothing to diagnose with.
async function fetchError(label: string, res: Response): Promise<Error> {
  const detail = await res.json().then(
    (body: unknown) => (body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
      ? (body as { error: string }).error
      : null),
  ).catch(() => null);
  return new Error(`${label} (HTTP ${res.status})${detail ? `: ${detail}` : ''}`);
}

async function fetchSettings(): Promise<SettingsConfig> {
  const res = await fetch('/api/settings');
  if (!res.ok) throw await fetchError('Failed to fetch settings', res);
  return res.json();
}

export async function saveSettings(settings: SettingsConfig): Promise<SaveSettingsResponse> {
  // PAN-1048 review feedback 004 (C4): WorkhorsePanel and RolesPanel save
  // workhorses + roles via their own PUTs. SettingsPage's parent formData is
  // populated once on mount and never refreshed, so a top-level save would
  // ship a stale workhorses/roles snapshot and silently undo every model-routing
  // change the user made through the child panels in this session.
  // Refetch before each PUT and overlay the latest workhorses/roles on top
  // of the parent's edits — those are the two slices the child panels own.
  let merged: SettingsConfig;
  try {
    const latest = await fetchSettings();
    // workhorses + roles live on the API payload but are not modelled on
    // SettingsConfig — child panels (WorkhorsePanel, RolesPanel) own those
    // slices and PUT them directly through their own typed payloads, so the
    // parent only needs to carry them through opaquely without losing them.
    const latestRouting = latest as unknown as {
      workhorses?: unknown;
      roles?: unknown;
    };
    const parentConversationPatch: SettingsConfig['conversations'] = {
      ...(settings.conversations?.compaction_model !== undefined
        ? { compaction_model: settings.conversations.compaction_model }
        : {}),
      ...(settings.conversations?.manual_compact_mode !== undefined
        ? { manual_compact_mode: settings.conversations.manual_compact_mode }
        : {}),
      ...(settings.conversations?.rich_compaction !== undefined
        ? { rich_compaction: settings.conversations.rich_compaction }
        : {}),
      ...(settings.conversations?.title_model !== undefined
        ? { title_model: settings.conversations.title_model }
        : {}),
      ...(settings.conversations?.handoff_author_model !== undefined
        ? { handoff_author_model: settings.conversations.handoff_author_model }
        : {}),
      // Background AI section edits these through the parent too; the embedding
      // card syncs its own saves back into parent formData, so the parent's
      // values are never stale for them (PAN-1589).
      ...(settings.conversations?.enrichment !== undefined
        ? { enrichment: settings.conversations.enrichment }
        : {}),
      ...(settings.conversations?.embeddings !== undefined
        ? { embeddings: settings.conversations.embeddings }
        : {}),
      ...(settings.conversations?.embedding_provider !== undefined
        ? { embedding_provider: settings.conversations.embedding_provider }
        : {}),
      ...(settings.conversations?.embedding_model !== undefined
        ? { embedding_model: settings.conversations.embedding_model }
        : {}),
      ...(settings.conversations?.embedding_auto_on_deep !== undefined
        ? { embedding_auto_on_deep: settings.conversations.embedding_auto_on_deep }
        : {}),
    };
    merged = {
      ...settings,
      conversations: {
        ...latest.conversations,
        ...parentConversationPatch,
      },
      ...(latestRouting.workhorses !== undefined
        ? { workhorses: latestRouting.workhorses }
        : {}),
      ...(latestRouting.roles !== undefined
        ? { roles: latestRouting.roles }
        : {}),
      // AppearanceSection (useDesignLanguage) saves ui.theme directly through
      // its own GET/PUT, bypassing formData the same way WorkhorsePanel and
      // RolesPanel bypass it — overlay the freshest value so a later
      // top-level save doesn't revert the operator's theme choice (PAN-3410).
      ...(latest.ui !== undefined ? { ui: latest.ui } : {}),
    } as SettingsConfig;
  } catch (err) {
    // PAN-7012: never PUT the parent's document unmerged. Its workhorses/roles can predate a
    // child panel's save, and the PUT replaces the whole document. The edit stays in formData.
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not read the current settings, so this change was not saved (${detail})`);
  }
  const res = await fetch('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(merged),
  });
  if (!res.ok) {
    const error = await res.text();
    let message = error || 'Failed to save settings';
    try {
      const parsed = JSON.parse(error) as { error?: unknown };
      if (typeof parsed.error === 'string') message = parsed.error;
    } catch {
      // Non-JSON error bodies are already usable as text.
    }
    throw new Error(message);
  }
  return res.json();
}

async function fetchCloisterConfig(): Promise<CloisterConfig> {
  const res = await fetch('/api/cloister/config', { credentials: 'include' });
  if (!res.ok) throw await fetchError('Failed to fetch Cloister config', res);
  return res.json();
}

async function fetchVoiceSettings(): Promise<VoiceSettings> {
  const res = await fetch('/api/voice/settings');
  if (!res.ok) throw await fetchError('Failed to fetch voice settings', res);
  return normalizeVoiceSettings(await res.json() as Partial<VoiceSettings>);
}

async function saveVoiceSettings(settings: VoiceSettings): Promise<VoiceSettings> {
  const res = await fetch('/api/voice/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  });
  if (!res.ok) {
    const error = await res.text();
    throw new Error(error || 'Failed to save voice settings');
  }
  return res.json();
}

export type SettingsPageView = 'loading' | 'error' | 'ready';

/**
 * Which whole-page view Settings shows (PAN-7000). Once both forms have loaded, a failed
 * background refetch keeps the page mounted: TanStack Query keeps `data` and sets `error`,
 * and degraded mode never hides mounted content (PAN-4279).
 */
export function settingsPageView(s: { loading: boolean; hasFormData: boolean; hasVoiceFormData: boolean }): SettingsPageView {
  if (s.loading) return 'loading';
  if (!s.hasFormData || !s.hasVoiceFormData) return 'error';
  return 'ready';
}

export function SettingsPage() {
  const queryClient = useQueryClient();
  const { prefs: uiPrefs, update: updateUIPrefs } = useUIPreferences();
  const { prefs: diffPrefs, update: updateDiffPrefs } = useDiffPreferences();
  const { data: codexAuth } = useCodexAuthStatus();
  const { data: settings, isLoading, error } = useQuery({
    queryKey: ['settings'],
    queryFn: fetchSettings,
  });
  const {
    data: cloisterConfig,
    error: cloisterConfigError,
  } = useQuery({
    queryKey: ['cloister-config'],
    queryFn: fetchCloisterConfig,
  });
  // Last-24h spend per background-AI source, for the Background AI section (PAN-1589).
  const { data: backgroundCost } = useQuery({
    queryKey: ['costs-background'],
    queryFn: async (): Promise<{ hours: number; bySource: Record<string, number> }> => {
      const res = await fetch('/api/costs/background');
      if (!res.ok) return { hours: 24, bySource: {} };
      return res.json();
    },
    refetchInterval: 60_000,
  });
  const {
    data: voiceSettings,
    isLoading: voiceSettingsLoading,
    error: voiceSettingsError,
  } = useQuery({
    queryKey: ['voice-settings'],
    queryFn: fetchVoiceSettings,
  });

  const [formData, setFormData] = useState<SettingsConfig | null>(null);
  const [cloisterFormData, setCloisterFormData] = useState<CloisterConfig | null>(null);
  const [voiceFormData, setVoiceFormData] = useState<VoiceSettings | null>(null);
  const [voiceHardwareSettings, setVoiceHardwareSettings] = useState<VoiceHardwareSettings>(loadVoiceHardwareSettings);
  const [orCatalog, setOrCatalog] = useState<OpenRouterCatalogResponse | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const [claudeAuth, setClaudeAuth] = useState<{
    installed: boolean;
    loggedIn: boolean;
    expired: boolean;
    subscriptionType: string | null;
    rateLimitTier: string | null;
    expiresAt: number | null;
    hasAnthropicApiKey: boolean;
  } | null>(null);
  const [activeSection, setActiveSection] = useState('model-routing');
  const [providerFocusRequest, setProviderFocusRequest] = useState<ProviderFocusRequest | null>(null);
  const {
    cloisterSaveDebounceRef,
    flushAutosave,
    markSaveError,
    markSaved,
    saveErrorMessage,
    saveStatus,
    scheduleAutosave,
    setSaveStatus,
  } = useAutosavePipeline({
    queryClient,
    saveSettings,
    saveVoiceSettings,
  });
  const {
    cancelReindexConfirm,
    confirmReindex,
    conversationSearch,
    conversationSearchEnabled,
    conversationSearchEstimate,
    conversationSearchModel,
    conversationSearchReindexPending,
    conversationSearchStatus,
    convConfig,
    convConfigDirty,
    convConfigError,
    convConfigLoading,
    convConfigSaving,
    embeddingTestResult,
    estimatingConversationSearch,
    handleConvConfigChange,
    handleConversationSearchChange,
    handleConversationSearchReindex,
    handleEmbeddingModelChange,
    handleSaveConvConfig,
    handleTestEmbeddingConnection,
    loadConvConfig,
    reindexConfirm,
    reindexConfirmBusy,
    reindexProgress,
    testingEmbedding,
  } = useConversationSearch({
    formData,
    voiceFormData,
    setFormData,
    scheduleAutosave,
    flushAutosave,
  });
  const { settings: jevSettings, usage: jevUsage, save: saveJevSettings, serverError: jevServerError } = useJevSettings();

  // A preset writes config.yaml outside the autosave pipeline (PAN-4400), so
  // formData is stale afterwards. Replace it with the fresh document, or the
  // next autosave's whole-document PUT reverts the preset's paths.
  const handlePresetChanged = useCallback(() => {
    void queryClient.fetchQuery({ queryKey: ['settings'], queryFn: fetchSettings, staleTime: 0 })
      .then((fresh) => { setFormData(fresh); })
      .catch((err: unknown) => {
        toast.error(`Reload Settings before editing: ${err instanceof Error ? err.message : String(err)}`);
      });
  }, [queryClient]);

  // The top-bar TTS control writes tts.volume outside the autosave pipeline (PAN-6650), so patch
  // formData too, or the next autosave's whole-document PUT reverts the new volume.
  useEffect(() => {
    const onTtsControlChanged = (event: Event) => {
      const volume = (event as CustomEvent<{ volume?: unknown }>).detail?.volume;
      if (typeof volume !== 'number') return;
      setFormData((prev) => (prev ? { ...prev, tts: { ...prev.tts, volume } } : prev));
    };
    window.addEventListener(TTS_CONTROL_CHANGED_EVENT, onTtsControlChanged);
    return () => window.removeEventListener(TTS_CONTROL_CHANGED_EVENT, onTtsControlChanged);
  }, []);

  const scrollToSection = useCallback((id: string) => {
    // A provider row (`provider-<id>`) sits inside the Providers section: keep
    // Providers highlighted in the nav and ask the row to open its key field.
    const provider = id.startsWith(PROVIDER_ROW_ID_PREFIX) ? id.slice(PROVIDER_ROW_ID_PREFIX.length) : null;
    setActiveSection(provider ? 'providers' : id);
    if (provider) setProviderFocusRequest({ provider, at: Date.now() });
    // Two problems to handle: (1) on a fresh navigation the section may not be
    // mounted on the first frame; (2) sections above the target (model lists,
    // TTS voice library, memory) load async and reflow the page for ~1.5s AFTER
    // the first scroll — a single smooth scroll then undershoots by hundreds of
    // px and lands short of the section (PAN-1600 follow-up). So keep re-aligning
    // until scrolling no longer moves the section, i.e. it's aligned and the
    // page has stopped reflowing.
    let tries = 0;
    let stable = 0;
    const step = () => {
      const el = document.getElementById(id);
      if (!el) {
        if (tries++ < 40) setTimeout(step, 50);
        return;
      }
      const before = Math.round(el.getBoundingClientRect().top);
      el.scrollIntoView({ behavior: tries === 0 ? 'smooth' : 'auto', block: 'start' });
      const after = Math.round(el.getBoundingClientRect().top);
      // Aligned + settled once an instant re-scroll no longer moves the section.
      stable = tries > 0 && Math.abs(after - before) <= 2 ? stable + 1 : 0;
      if (stable < 2 && tries++ < 60) setTimeout(step, 120);
    };
    step();
  }, []);

  // Deep-link from other surfaces (e.g. the app-bar Low-cost mode pill). Handles
  // both cases: navigated-then-mounted (consume the pending intent on mount) and
  // already-open (react to the live event) — PAN-1600.
  useEffect(() => {
    // PAN-6733: /settings#<section-id> is the URL form of requestSettingsSection; an in-app intent wins.
    const pending = initialSettingsSection(window.location.hash);
    if (pending) scrollToSection(pending);
    // PAN-6770: a request handled live is consumed, so it cannot replay on a later mount.
    return subscribeSettingsSection(scrollToSection);
  }, [scrollToSection]);

  const fetchClaudeAuth = async () => {
    try {
      const res = await fetch('/api/settings/claude-auth');
      if (res.ok) setClaudeAuth(await res.json());
    } catch { /* ignore */ }
  };

  useEffect(() => { void fetchClaudeAuth(); }, []);

  useEffect(() => {
    fetchOpenRouterCatalog().then(setOrCatalog);
  }, []);

  const openRouterFavoriteModels = useMemo<OpenRouterFavoriteModel[]>(() => {
    if (!orCatalog) return [];
    return orCatalog.models
      .filter((m) => orCatalog.favorites.includes(m.id))
      .map((m) => ({
        id: m.id,
        name: m.name,
        promptCostPer1M: m.promptCostPer1M,
        completionCostPer1M: m.completionCostPer1M,
        contextLength: m.contextLength,
        supportsThinking: m.supportsThinking,
        category: m.category,
      }));
  }, [orCatalog]);

  useEffect(() => {
    if (settings && !formData) {
      setFormData(settings);
    }
  }, [settings, formData]);

  useEffect(() => {
    if (cloisterConfig && !cloisterFormData) {
      setCloisterFormData(cloisterConfig);
    }
  }, [cloisterConfig, cloisterFormData]);

  useEffect(() => {
    if (voiceSettings && !voiceFormData) {
      setVoiceFormData(voiceSettings);
    }
  }, [voiceSettings, voiceFormData]);

  useEffect(() => {
    window.localStorage.setItem(VOICE_HARDWARE_STORAGE_KEY, JSON.stringify(voiceHardwareSettings));
  }, [voiceHardwareSettings]);

  // Shared chat-model <option> list (same catalog as the Conversations selects).
  // MUST be declared before the early returns below — it's a hook (PAN-1597 fix:
  // a misplaced useMemo here caused React error #310 / hooks-order violation that
  // crashed the entire Settings page).
  const chatModelOptionEls = useMemo(() => [
    ...Object.entries(MODELS_BY_PROVIDER).flatMap(([, providerDef]) =>
      providerDef.models.map((model) => (
        <option key={model.id} value={model.id}>{providerDef.name} — {model.name}</option>
      )),
    ),
    ...openRouterFavoriteModels.map((model) => (
      <option key={model.id} value={model.id}>OpenRouter — {model.name}</option>
    )),
  ], [openRouterFavoriteModels]);

  const view = settingsPageView({ loading: isLoading || voiceSettingsLoading, hasFormData: formData !== null, hasVoiceFormData: voiceFormData !== null });
  if (view === 'loading') {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="w-8 h-8 text-primary animate-spin" />
      </div>
    );
  }

  if (view === 'error' || !formData || !voiceFormData) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-destructive">
          Error: {(error as Error)?.message || (voiceSettingsError as Error)?.message || 'Failed to load settings'}
        </div>
      </div>
    );
  }

  // Apply a settings patch and autosave it. Pass debounce for text inputs and
  // sliders; click-style controls save immediately.
  const applySettings = (next: SettingsConfig, opts: { debounce?: boolean } = {}) => {
    setFormData(next);
    scheduleAutosave({ settings: next, voiceSettings: voiceFormData }, opts);
  };

  const applyVoiceSettings = (next: VoiceSettings, opts: { debounce?: boolean } = {}) => {
    setVoiceFormData(next);
    scheduleAutosave({ settings: formData, voiceSettings: next }, opts);
  };

  const handleHarnessModelPermutationsToggle = (enabled: boolean) => {
    applySettings({
      ...formData,
      experimental: {
        ...formData.experimental,
        showHarnessModelPermutations: enabled,
      },
    });
  };

  const handlePermissionModeChange = (mode: 'auto' | 'bypass') => {
    applySettings({
      ...formData,
      claude: {
        ...formData.claude,
        permissionMode: mode,
      },
    });
  };

  const handleCodexPermissionModeChange = (mode: 'read-only' | 'workspace' | 'auto-review' | 'full-access') => {
    applySettings({
      ...formData,
      codex: {
        ...formData.codex,
        permissionMode: mode,
      },
    });
  };


  return (
    <SettingsLayout
      header={
        <SettingsHeader
          title="Settings"
          status={saveStatus}
        />
      }
      sidebar={
        <SettingsSidebarNav
          items={SETTINGS_NAV_ITEMS}
          activeId={activeSection}
          onSelect={scrollToSection}
        />
      }
    >
      {/* Model Routing */}
      <section id="model-routing" className="py-6 scroll-mt-4">
        <h2 className="text-foreground text-base font-semibold tracking-tight mb-4">
          Model Routing
        </h2>

        <ModelPresetsBar onPresetChanged={handlePresetChanged} beforePreview={flushAutosave} />
        <WorkhorsePanel />
        <RolesPanel />
      </section>

      <ProviderManagementSection
        claudeAuth={claudeAuth}
        codexAuth={codexAuth}
        formData={formData}
        onHarnessModelPermutationsToggle={handleHarnessModelPermutationsToggle}
        onOpenRouterApiKeySaved={(savedKey) => {
          setFormData(prev => prev ? {
            ...prev,
            api_keys: { ...prev.api_keys, openrouter: savedKey },
          } : prev);
        }}
        onSettingsChange={applySettings}
        focusRequest={providerFocusRequest}
      />

      <PermissionsSection
        formData={formData}
        onClaudePermissionModeChange={handlePermissionModeChange}
        onCodexPermissionModeChange={handleCodexPermissionModeChange}
      />

      <SecuritySection />
      <AgentIsolationSection />
      <ComputerUseSection />

      <HarnessesSection formData={formData} onSettingsChange={applySettings} />

      <TieredExecutionSection
        formData={formData}
        saveErrorMessage={saveErrorMessage}
        saveStatus={saveStatus}
        onSettingsChange={applySettings}
      />
      <SwarmSettingsSection formData={formData} onSettingsChange={applySettings} />

      <CloisterSection
        cloisterConfigError={cloisterConfigError}
        cloisterFormData={cloisterFormData}
        cloisterSaveDebounceRef={cloisterSaveDebounceRef}
        markSaveError={markSaveError}
        markSaved={markSaved}
        setCloisterFormData={setCloisterFormData}
        setSaveStatus={setSaveStatus}
      />

      <CloseOutSection
        markSaveError={markSaveError}
        markSaved={markSaved}
        setSaveStatus={setSaveStatus}
      />

      <MergeTrainBatchingSection />

      <SessionVaultSection />

      <AnywhereSection />

      <RemoteSection
        formData={formData}
        onSettingsChange={applySettings}
      />

      <AccessTokensSection
        formData={formData}
        onSettingsChange={applySettings}
      />

      <VoiceSettingsSection
        voiceFormData={voiceFormData}
        voiceHardwareSettings={voiceHardwareSettings}
        onVoiceSettingsChange={applyVoiceSettings}
        onVoiceHardwareSettingsChange={setVoiceHardwareSettings}
      />

      <ConversationSettingsSection
        formData={formData}
        onSettingsChange={applySettings}
        openRouterFavoriteModels={openRouterFavoriteModels}
      >
        <AutoSettleOnMergeRow />
        <ConversationSearchSection
          conversationSearch={conversationSearch}
          conversationSearchEnabled={conversationSearchEnabled}
          conversationSearchEstimate={conversationSearchEstimate}
          conversationSearchModel={conversationSearchModel}
          conversationSearchReindexPending={conversationSearchReindexPending}
          conversationSearchStatus={conversationSearchStatus}
          convConfig={convConfig}
          convConfigDirty={convConfigDirty}
          convConfigError={convConfigError}
          convConfigLoading={convConfigLoading}
          convConfigSaving={convConfigSaving}
          embeddingTestResult={embeddingTestResult}
          estimatingConversationSearch={estimatingConversationSearch}
          hasOpenAiKey={Boolean(formData.api_keys.openai)}
          loadConvConfig={loadConvConfig}
          reindexConfirm={reindexConfirm}
          reindexConfirmBusy={reindexConfirmBusy}
          reindexProgress={reindexProgress}
          testingEmbedding={testingEmbedding}
          onCancelReindexConfirm={cancelReindexConfirm}
          onConfirmReindex={confirmReindex}
          onConversationSearchChange={handleConversationSearchChange}
          onConversationSearchReindex={handleConversationSearchReindex}
          onConvConfigChange={handleConvConfigChange}
          onEmbeddingModelChange={handleEmbeddingModelChange}
          onSaveConvConfig={handleSaveConvConfig}
          onTestEmbeddingConnection={handleTestEmbeddingConnection}
        />
      </ConversationSettingsSection>

      <MemorySection
        formData={formData}
        onSettingsChange={applySettings}
      />

      <BackgroundAiSection
        backgroundCost={backgroundCost}
        chatModelOptionEls={chatModelOptionEls}
        formData={formData}
        onSettingsChange={applySettings}
        jev={{ settings: jevSettings, usage: jevUsage, serverError: jevServerError, onSave: saveJevSettings }}
      />

      <TerminalSection
        formData={formData}
        onSettingsChange={applySettings}
      />

      <BrowserSection />

      <TtsConfigurationSection
        formData={formData}
        onSettingsChange={applySettings}
      />

      <TrackerKeysSection
        formData={formData}
        onSettingsChange={applySettings}
      />

      <GitHubIdentitiesSection />

      <NetworkSection formData={formData} onSettingsChange={applySettings} />

      <UsageSection formData={formData} onSettingsChange={applySettings} />
      <CurrencySection formData={formData} onSettingsChange={applySettings} />

      <AppearanceSection
        uiPrefs={uiPrefs}
        updateUIPrefs={updateUIPrefs}
      />

      <DiffSection
        diffPrefs={diffPrefs}
        updateDiffPrefs={updateDiffPrefs}
      />

      <MaintenanceSection
        clearingCache={clearingCache}
        queryClient={queryClient}
        setClearingCache={setClearingCache}
      />

      {/* Desktop App settings — shown only inside Electron */}
      <div id="desktop" className="py-6 scroll-mt-4">
        <DesktopSettingsSection />
      </div>

      <TelemetrySection
        formData={formData}
        saveStatus={saveStatus}
        onSettingsChange={applySettings}
      />

      <ExperimentalSection
        formData={formData}
        saveStatus={saveStatus}
        onSettingsChange={applySettings}
      />


    </SettingsLayout>
  );
}
