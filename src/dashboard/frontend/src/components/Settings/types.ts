import type { DesignLanguage, EffortLevel } from '@overdeck/contracts';
import type { ConfigurableProvider } from '../../../../../lib/configurable-providers.js';
// Settings data types matching the new config.yaml structure
// Now uses smart (capability-based) model selection instead of static presets

export type Provider = ConfigurableProvider;

export type ModelId = string;
export type Harness = 'claude-code' | 'pi' | 'ohmypi' | 'codex' | 'acp' | 'kimi-code' | 'muse' | 'opencode' | 'prime-agent' | 'grok' | 'antigravity';
export type HarnessOverride = Harness | '';
export type XBriefDifficulty = 'trivial' | 'simple' | 'medium' | 'complex' | 'expert';
export type XBriefItemKind = 'docs' | 'api' | 'backend' | 'frontend' | 'infra' | 'test' | 'refactor' | 'design' | 'spike' | 'research' | 'decision';

/** One `usage.model_prices` row (PAN-6056): a read-time price override or model mapping, USD per 1M tokens. */
export interface ModelPriceRow {
  map_to?: string;
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
}

export interface ProvidersConfig {
  anthropic: boolean;
  openai: boolean;
  google: boolean;
  zai: boolean;
  kimi: boolean;
  minimax: boolean;
  mimo: boolean;
  openrouter: boolean;
  nous: boolean;
  dashscope: boolean;
  xai?: boolean;
  opencode?: boolean;
  "opencode-go"?: boolean;
  grok?: boolean;
  meta?: boolean;
}

export type WorkhorseSlot = 'expensive' | 'mid' | 'cheap';
export type RoleId = 'plan' | 'work' | 'review' | 'test' | 'ship';
export type ModelRef = string;

export interface RoleSubConfig {
  model?: ModelRef;
}

export interface RoleConfig {
  model?: ModelRef;
  sub?: Record<string, RoleSubConfig>;
}

export type WorkhorsesConfig = Partial<Record<WorkhorseSlot, ModelRef>>;
export type RolesConfig = Partial<Record<RoleId, RoleConfig>>;

export interface ModelsConfig {
  providers: ProvidersConfig;
  provider_harnesses?: Partial<Record<Provider, HarnessOverride>>;
  provider_default_harnesses?: Partial<Record<Provider, Harness>>;
  /** PAN-8204: GatewaysPanel owns these through its own route; the page never sends them. */
  custom_gateways?: Record<string, unknown>;
  gemini_thinking_level?: number; // 1-4 (Minimal, Low, Medium, High)
  default_conversation_model?: ModelId;
}

export interface ApiKeysConfig {
  openai?: string;
  google?: string;
  zai?: string;
  kimi?: string;
  minimax?: string;
  mimo?: string;
  openrouter?: string;
  nous?: string;
  dashscope?: string;
  xai?: string;
  /** PAN-4369: TypeSafe console key or OpenCode Zen key for the optional Jev client. */
  typesafe?: string;
  /** PAN-7837: Google Stitch key of the `stitch` skill pack. */
  stitch?: string;
}

export interface TrackerKeysConfig {
  linear?: string;
  github?: string;
  gitlab?: string;
  rally?: string;
  jira?: string;
  jira_email?: string;
  jira_base_url?: string;
}

export interface TtsConfig {
  enabled?: boolean;
  voice?: string;
  statusVoice?: string;
  volume?: number;
  rate?: number;
  maxChars?: number;
  dropInfoWhenFull?: boolean;
  voiceMap?: Record<string, string>;
  mutedSources?: string[];
  utteranceTemplates?: Record<string, string>;
  mutedIssues?: string[];
}

export interface VoiceSettings {
  stt: {
    provider: 'moonshine' | 'google-cloud';
    moonshine: { model: string };
    googleCloud: { apiKey: string; model: string };
  };
  autopreso: {
    provider: 'openai' | 'codex' | 'ollama';
    model: string;
  };
}

export interface VoiceHardwareSettings {
  inputDevice: string;
  outputDevice: string;
  volume: number;
}

export interface MemorySettingsConfig {
  provider?: 'anthropic' | 'cliproxy' | 'claude-cli';
  model?: string;
  per_day_cost_cap_usd?: number;
  fallback_provider?: 'anthropic' | 'cliproxy' | 'claude-cli' | '';
  fallback_model?: string;
  fallback_chain?: Array<{ provider: 'anthropic' | 'cliproxy' | 'claude-cli'; model: string }>;
  observations_enabled?: boolean;
  prompt_time_injection_enabled?: boolean;
  rollup_pending_threshold?: number;
  sidebar_refresh_interval_ms?: number;
  worker_concurrency?: number;
}

/** Background AI feature keys (mirrors src/lib/background-ai/registry.ts). */
export type BackgroundAiFeature =
  | 'conversationTitles'
  | 'titleRefinement'
  | 'memoryExtraction'
  | 'memoryQueryExpansion'
  | 'conversationEnrichment'
  | 'sessionEmbeddings'
  | 'summaryFork'
  | 'ttsSummarizer'
  | 'jevTurnEndAssessment'
  | 'jevAcceptanceCriteriaReview'
  | 'jevMemoryRelevance';

export interface BackgroundAiConfig {
  cheap_mode?: boolean;
  features?: Partial<Record<BackgroundAiFeature, boolean>>;
}

/** UI metadata for each background AI feature toggle. */
export const BACKGROUND_AI_FEATURE_META: ReadonlyArray<{
  key: BackgroundAiFeature;
  label: string;
  description: string;
}> = [
  { key: 'conversationTitles', label: 'Conversation titles', description: 'Generate a title for a new conversation from its first message.' },
  { key: 'titleRefinement', label: 'Title refinement', description: 'Refine a conversation title once the first assistant reply arrives.' },
  { key: 'memoryExtraction', label: 'Memory extraction', description: 'Extract structured observations from running agent transcripts.' },
  { key: 'memoryQueryExpansion', label: 'Memory query expansion', description: 'Expand memory search queries into related terms for better recall.' },
  { key: 'conversationEnrichment', label: 'Conversation enrichment', description: 'Summarize and tag discovered sessions for search and display.' },
  { key: 'sessionEmbeddings', label: 'Session embeddings', description: 'Build embedding vectors for semantic conversation search.' },
  { key: 'summaryFork', label: 'Summary fork / compaction', description: 'Summarize a transcript on compaction or handoff fallback.' },
  { key: 'ttsSummarizer', label: 'TTS activity narration', description: 'Summarize recent activity into spoken narration utterances.' },
  // PAN-4369: optional TypeSafe Jev judgment calls, off by default. Each description is part of
  // the data-disclosure surface: it names exactly what the feature sends to TypeSafe.
  { key: 'jevTurnEndAssessment', label: 'Jev: turn-end classification', description: "Sends an agent's last message (trimmed to about 6,000 characters) and its role to TypeSafe to classify why the agent stopped." },
  { key: 'jevAcceptanceCriteriaReview', label: 'Jev: acceptance-criteria review', description: "Sends the id and title text of each acceptance criterion of the plan's non-cancelled items to TypeSafe at plan finalize, for advisory warnings." },
  { key: 'jevMemoryRelevance', label: 'Jev: memory relevance filter', description: 'Sends your prompt and up to 20 memory snippets (about 600 characters each) to TypeSafe to drop irrelevant memories before injection.' },
];

/** Mirrors src/lib/jev/settings-validation.ts's JevRoute (PAN-4508). */
export type JevRoute = 'zen' | 'direct' | 'custom';

/** GET /api/jev/settings response shape (mirrors src/lib/jev/settings.ts's JevSettingsView). */
export interface JevSettingsView {
  configured: boolean;
  route: JevRoute;
  baseUrl?: string;
  model?: string;
  timeoutMs: number;
  apiKeyRef: string;
}

/** PUT /api/jev/settings request body (mirrors src/lib/jev/settings-validation.ts's JevSettingsInput). */
export interface JevSettingsInput {
  route: JevRoute;
  model: string;
  timeoutMs: number;
}

export interface JevFeatureUsage {
  calls24h: number;
  lastCallAt: string | null;
  lastError: { at: string; reason: string; status?: number } | null;
}

/** GET /api/jev/usage response shape (mirrors src/lib/jev/usage-log.ts's JevUsageSummary). */
export interface JevUsageView {
  hours: number;
  features: {
    jevTurnEndAssessment: JevFeatureUsage;
    jevAcceptanceCriteriaReview: JevFeatureUsage;
    jevMemoryRelevance: JevFeatureUsage;
  };
}

export interface ConversationSearchConfig {
  enabled?: boolean;
  provider?: 'openai';
  model?: string;
  apiKeyRef?: string;
  dbPath?: string;
}

export interface TieredExecutionConfig {
  enabled: boolean;
  tiers: Record<string, {
    /** A model id or a `workhorse:<slot>` ref (PAN-4191). */
    model: ModelId;
    /** PAN-4191: set by the server when `model` is the dereffed value of this ref. */
    modelRef?: string;
    harness: Harness;
    difficulties: XBriefDifficulty[];
    /** PAN-2391: weighted entries this tier spreads tasks across. When
     * present, model/harness above are the max-weight representative. */
    distribution?: Array<{ model: ModelId; modelRef?: string; harness: Harness; weight: number }>;
    /** PAN-4257: reasoning effort this tier launches its agents at. */
    effort?: EffortLevel;
  }>;
  supervisor?: {
    model: ModelId;
    modelRef?: string;
    harness: Harness;
    subscribe: 'all' | 'flagged' | 'sampled';
  };
  by_kind?: Partial<Record<XBriefItemKind, string>>;
  byKind?: Partial<Record<XBriefItemKind, string>>;
  feed?: {
    callouts: 'off' | 'notify' | 'corroborate';
    exclude: string[];
    exclude_subjects: string[];
    max_diff_bytes: number | null;
  };
  escalation?: {
    enabled: boolean;
    retries_at_tier: number;
    max_promotions: number;
    /** PAN-4257: raise effort a step before promoting to the next tier's model. */
    effort_first?: boolean;
  };
  compaction_reroute?: 'off' | 'on';
  replay_threshold: number;
  difficultyToTier?: Partial<Record<XBriefDifficulty, string>>;
}

export interface SettingsConfig {
  swarm?: { mode: 'off' | 'auto' | 'always'; maxSlots: number; autoAdvance: boolean };
  workhorses?: WorkhorsesConfig;
  roles?: RolesConfig;
  models: ModelsConfig;
  api_keys: ApiKeysConfig;
  agents?: {
    rtk?: {
      enabled?: boolean;
    };
  };
  telemetry?: {
    enabled: boolean;
    effectiveEnabled?: boolean;
    /** PAN-5084: why effectiveEnabled is false; omitted when telemetry is on. */
    disabledBy?: 'environment' | 'config' | 'ci' | 'temporary_home';
    installId?: string;
    /** PAN-5084: what kind of install reported telemetry. */
    installKind?: 'user' | 'remote_vm' | 'dev_checkout' | 'container';
    /** PAN-4264: send a pseudonymous operatorHash so one operator's installs group. */
    operatorGrouping?: boolean;
    operatorHash?: string;
  };
  memory?: MemorySettingsConfig;
  background_ai?: BackgroundAiConfig;
  tts_summarizer?: {
    model?: ModelId;
    enabled?: boolean;
  };
  openrouter?: {
    favorites?: string[];
  };
  tracker_keys?: TrackerKeysConfig;
  conversationSearch?: ConversationSearchConfig;
  tts?: TtsConfig;
  tmux?: {
    config_mode?: 'managed' | 'inherit-user';
  };
  /** Overdeck Theme design language (PAN-3410). Owned by useDesignLanguage, not the Settings form — see saveSettings' pre-save refetch. */
  ui?: {
    theme?: DesignLanguage;
  };
  conversations?: {
    compaction_model?: ModelId;
    manual_compact_mode?: 'claude-code' | 'overdeck-native';
    rich_compaction?: boolean;
    title_model?: ModelId;
    handoff_author_model?: ModelId;
    watch_dirs?: string[];
    scan_max_parallel?: number | null;
    embeddings?: boolean;
    embedding_provider?: 'openai' | 'voyage' | 'ollama';
    embedding_model?: string;
    embedding_auto_on_deep?: boolean;
    enrichment?: {
      quick_model?: string | null;
      deep_model?: string | null;
      max_parallel?: number;
      cost_confirm_threshold?: number;
    };
  };
  experimental?: {
    /** Show experimental dashboard surfaces in navigation and direct routes. */
    experimentalFeatures?: boolean;
    /** Use Claude Code Channels delivery for conversations/messages. */
    claudeCodeChannels?: boolean;
    /** Enable legacy Claude Code Channels MCP wiring for new eligible work agents. */
    claudeCodeChannelsMcp?: boolean;
    /** Render dashboard chat markdown with Streamdown instead of ReactMarkdown. */
    streamdownRenderer?: boolean;
    /** Show explicit harness/model permutations in dashboard model pickers. */
    showHarnessModelPermutations?: boolean;
  };
  /**
   * Permission mode for spawned Claude Code agents.
   *
   * 'auto' (default for new installations) — --permission-mode default plus Overdeck's auto-approve hook
   * 'bypass'                               — --permission-mode bypassPermissions
   */
  claude?: {
    permissionMode?: 'auto' | 'bypass';
  };
  /**
   * Permission mode for Codex TUI conversation sessions.
   *
   * 'read-only'   — asks before any write or command (approval_policy=on-request + sandbox=read-only)
   * 'workspace'   — works freely inside cwd, asks before going outside (default)
   * 'auto-review' — a sub-agent auto-reviews approval requests (approval_policy=on-request + approvals_reviewer=auto_review)
   * 'full-access' — no prompts, full filesystem + network access
   */
  codex?: {
    permissionMode?: 'read-only' | 'workspace' | 'auto-review' | 'full-access';
  };
  remote?: {
    resiliency_tier?: 'ephemeral' | 'durable';
    max_concurrent_agents?: number;
  };
  dashboard?: { require_token_mint?: boolean };
  /** PAN-5108: machine-wide automatic coding-agent CLI updates (default true). */
  harnesses?: { auto_update?: boolean };
  /** PAN-6010: the currency/locale costs display in. */
  display?: { currency?: string; locale?: string };
  /** PAN-7396: whether background work spares the network link. */
  network?: { data_mode?: 'auto' | 'normal' | 'low' };
  usage?: {
    claude_polling?: boolean;
    refresh_minutes?: number;
    zai_site?: 'z.ai' | 'bigmodel'; // PAN-6055
    // PAN-6057: limit settings
    warn_percent?: number;
    notify?: boolean;
    auto_continue?: boolean;
    snooze_limited?: boolean;
    fallback_model?: string | null;
    idle_compaction?: 'on_return' | 'before_cache_expiry' | 'never';
    model_prices?: Record<string, ModelPriceRow>; // PAN-6056
  }; // PAN-6054, PAN-6055, PAN-6056, PAN-6057
  tiered_execution?: TieredExecutionConfig;
}
