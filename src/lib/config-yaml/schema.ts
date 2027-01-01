import type { ConfigurableProvider } from '../configurable-providers.js';
import type { ModelId } from '../settings.js';
import type { ModelProvider } from '../model-fallback.js';
import type { EffortLevel } from '../model-capabilities.js';
import { type DesignLanguage, EFFORT_LEVELS } from '@overdeck/contracts';
import type { SubscriptionPlan, AuthMode } from '../subscription-types.js';
import type { RuntimeName } from '../runtimes/types.js';
import type { BackgroundAiFeature } from '../background-ai/registry.js';
import type { TieredExecutionConfig, ValidatedTieredExecutionConfig } from '../agents/tier-table-types.js';
import type { TerminalBackendName } from '../terminal-backends/types.js';
import type { CpuResourcesConfig, CpuResourcesYamlConfig } from './schema-cpu.js';
import type { DiskResourcesConfig, DiskResourcesYamlConfig } from './schema-disk.js';
import type { DashboardYamlConfig, NormalizedDashboardConfig } from './schema-dashboard.js';
import type { HarnessesYamlConfig, NormalizedHarnessesConfig } from './schema-harnesses.js';
import type { NormalizedOllamaConfig, YamlOllamaConfig } from './ollama.js';
import type { NormalizedGateways, YamlGatewayConfig } from './gateways.js';

export type { SubscriptionPlan, AuthMode };

/** Keys `api_keys` (YAML) and `apiKeys` (normalized) may hold. */
export type ApiKeyName = 'openai' | 'voyage' | 'google' | 'minimax' | 'zai' | 'kimi' | 'mimo' | 'openrouter' | 'nous' | 'dashscope' | 'xai' | 'quantumllama' | 'typesafe' | 'stitch';

/** Which credential the antigravity harness uses (PAN-6434). Unset = automatic. */
export type AntigravityAuthSetting = 'google-sign-in' | 'api-key' | 'agent-platform';

/**
 * Provider configuration (enable/disable + API keys)
 */
export interface ProviderConfig {
  /** Whether this provider is enabled */
  enabled: boolean;
  /** API key (optional, can use env var) */
  api_key?: string;
  /** Default harness for this provider's models. Role/request harnesses override this. */
  harness?: RuntimeName;
  /** Authentication mode: api-key (default) or subscription (OAuth) */
  auth?: AuthMode;
  /** Subscription plan tier (only used when auth is 'subscription') */
  plan?: SubscriptionPlan;
  /** google only: the antigravity harness's credential (PAN-6434). Read even when the provider is disabled. */
  antigravity_auth?: AntigravityAuthSetting;
}

/**
 * Shadow mode configuration
 */
export interface ShadowConfig {
  /** Global shadow mode default */
  enabled?: boolean;

  /** Per-tracker overrides */
  trackers?: {
    linear?: boolean;
    github?: boolean;
    gitlab?: boolean;
    rally?: boolean;
  };
}

export type TmuxConfigMode = 'managed' | 'inherit-user';

export interface TmuxConfig {
  /** Whether Overdeck uses its own tmux server/config or inherits the user's tmux config */
  config_mode?: TmuxConfigMode;
}

export interface MemoryConfig {
  extraction?: {
    provider?: 'anthropic' | 'cliproxy' | 'claude-cli';
    model?: string;
    per_day_cost_cap_usd?: number;
    fallback_chain?: Array<{ provider: 'anthropic' | 'cliproxy' | 'claude-cli'; model: string }>;
  };
  features?: {
    observations?: boolean;
    prompt_time_injection?: boolean;
    knowledge_index?: boolean;
  };
  rollup_pending_threshold?: number;
  sidebar_refresh_interval_ms?: number;
  worker_concurrency?: number;
}

/**
 * Background AI configuration (PAN-1583).
 *
 * `cheap_mode` is the high-level low-cost master switch: when true, every
 * optional background AI feature is disabled in one click, regardless of its
 * individual `features.<key>` toggle. Individual toggles let the user enable or
 * disable each background AI feature independently when cheap mode is off.
 *
 * `cheap_mode` defaults ON (PAN-1589): background AI is off until the user
 * opts in. While it is on, the dashboard status bar shows a "Low-cost mode"
 * pill linking to this config section.
 */
export interface BackgroundAiConfig {
  cheap_mode?: boolean;
  features?: Partial<Record<BackgroundAiFeature, boolean>>;
}

export const COMPLIANCE_MODES = ['off', 'advisory', 'enforcing'] as const;
export type ComplianceMode = typeof COMPLIANCE_MODES[number];

export interface ComplianceConfig {
  mode?: ComplianceMode;
}

export interface NormalizedComplianceConfig {
  mode: ComplianceMode;
}

export type PlanningMode = 'interactive' | 'auto' | 'skip';

export interface PlanningConfig {
  /** Default planning depth for pan start on an unplanned issue. */
  default_mode?: PlanningMode;
}

export interface NormalizedPlanningConfig {
  defaultMode: PlanningMode;
}

export type ResiliencyTier = 'ephemeral' | 'durable';

export interface RemoteConfig {
  /** Durability/resiliency tier for remote work agents. */
  resiliency_tier?: ResiliencyTier;
  /** Maximum concurrent remote work agents (0 = unlimited). */
  max_concurrent_agents?: number;
}

export interface NormalizedRemoteConfig {
  resiliencyTier: ResiliencyTier;
  maxConcurrentAgents: number;
}

export interface FeatureRegistryClassificationConfig {
  enabled?: boolean;
  provider?: 'anthropic' | 'cliproxy';
  model?: string;
  per_day_cost_cap_usd?: number;
}

export interface FeatureRegistryConfig {
  classification?: FeatureRegistryClassificationConfig;
}

export interface NormalizedFeatureRegistryConfig {
  classification: {
    enabled: boolean;
    provider: 'anthropic' | 'cliproxy';
    model: string;
    perDayCostCapUsd: number;
  };
}

export interface KnowledgeConfig {
  /** Spawn `pan knowledge <issue> --retro` after a successful merge lifecycle. Default: false. */
  post_merge_auto_retro?: boolean;
}

export interface NormalizedKnowledgeConfig {
  postMergeAutoRetro: boolean;
}

export interface ContextConfig {
  /**
   * Per-bundled-rule enable map, keyed by rule file basename without `.md`
   * (e.g. `ste-writing`). Absent or `true` folds the rule into rendered
   * context; `false` omits it. Evaluated at render time (`pan sync` and the
   * dashboard Context-page preview), so toggling needs a sync + new session.
   */
  rules?: Record<string, boolean>;
  /** PAN-4265: dashboard runs the light `pan sync` itself when sync inputs change (default true). */
  auto_sync?: boolean;
}

export interface NormalizedContextConfig {
  rules: Record<string, boolean>;
  autoSync: boolean;
}

export type ManualCompactMode = 'claude-code' | 'overdeck-native';

export interface ConversationsConfig {
  /** Model used for Overdeck-native conversation compaction */
  compaction_model?: ModelId;
  /** How typed /compact in the conversation composer is handled */
  manual_compact_mode?: ManualCompactMode;
  /** Whether to use the richer 9-section summary format (more tokens, less efficient incremental updates) */
  rich_compaction?: boolean;
  /** Model used for AI-generated conversation titles (default: claude-haiku-5-5) */
  title_model?: ModelId;
  /** Model that writes the one-shot summary seeding a summary or handoff fork when the request names none (default: claude-sonnet-5-5, PAN-4160). */
  fork_summary_model?: ModelId;
  /** Model used to author external handoff docs (`pan handoff`) when no per-call model is given. Required for `pan handoff` to work — there is no default (PAN-3860); unset fails the handoff loudly. */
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
}

export type ConversationSearchProvider = 'openai';

export interface ConversationSearchConfig {
  /** Whether conversation semantic search is enabled. Default: false. */
  enabled?: boolean;
  /** Embedding provider. Default: 'openai'. */
  provider?: ConversationSearchProvider;
  /** Embedding model. Default: 'text-embedding-3-small'. */
  model?: string;
  /** Name of an env var or config key holding the API key. Default: provider's standard env var. */
  apiKeyRef?: string;
  /** Path to the sidecar embeddings DB. Default: ~/.overdeck/conversations/embeddings.db. */
  dbPath?: string;
}

export interface NormalizedConversationSearchConfig {
  enabled: boolean;
  provider: ConversationSearchProvider;
  model: string;
  apiKeyRef: string | undefined;
  dbPath: string;
}

export type DocsEmbeddingProvider = 'local' | 'openai';
export type DocsClassifierProvider = 'anthropic' | 'cliproxy';
export type DocsPrdStatus = 'active' | 'planned' | 'completed';

export interface DocsConfig {
  enabled?: boolean;
  prompt_injection?: boolean;
  cli?: boolean;
  trigger?: {
    regexes?: string[];
    case_sensitive?: boolean;
  };
  corpus?: {
    docs?: boolean;
    skills?: boolean;
    rules?: boolean;
    claude_md?: boolean;
    prds?: boolean;
    prd_statuses?: DocsPrdStatus[];
    max_chunk_tokens?: number;
  };
  budget?: {
    injection_rate?: number;
    turn_window?: number;
    max_tokens_per_injection?: number;
    max_chunks_per_injection?: number;
    bypass_classifier_threshold?: number;
  };
  embedding?: {
    provider?: DocsEmbeddingProvider;
    model?: string;
    dimensions?: number;
  };
  classifier?: {
    enabled?: boolean;
    provider?: DocsClassifierProvider;
    model?: string;
    threshold?: number;
    timeout_ms?: number;
  };
}

export interface NormalizedDocsConfig {
  enabled: boolean;
  promptInjectionEnabled: boolean;
  cliEnabled: boolean;
  trigger: {
    regexes: string[];
    caseSensitive: boolean;
  };
  corpus: {
    docs: boolean;
    skills: boolean;
    rules: boolean;
    claudeMd: boolean;
    prds: boolean;
    prdStatuses: DocsPrdStatus[];
    maxChunkTokens: number;
  };
  budget: {
    injectionRate: number;
    turnWindow: number;
    maxTokensPerInjection: number;
    maxChunksPerInjection: number;
    bypassClassifierThreshold: number;
  };
  embedding: {
    provider: DocsEmbeddingProvider;
    model: string;
    dimensions: number;
  };
  classifier: {
    enabled: boolean;
    provider: DocsClassifierProvider;
    model: string;
    threshold: number;
    timeoutMs: number;
  };
}

/**
 * TTS summarizer configuration
 */
export interface TtsSummarizerConfig {
  /** Whether the TTS summarizer is active */
  enabled?: boolean;
  /** Model ID to use for summarization (default: gpt-5.4-mini) */
  model?: ModelId;
  /** Seconds to batch activity before summarizing (default: 15) */
  batch_window_seconds?: number;
}

export interface TtsDaemonConfig {
  enabled?: boolean;
  /** Announce planning/work agent lifecycle (start + finish) via TTS. Default true. */
  lifecycle?: boolean;
  voice?: string;
  statusVoice?: string;
  volume?: number;
  rate?: number;
  maxChars?: number;
  dropInfoWhenFull?: boolean;
  daemonPort?: number;
  daemonHost?: string;
  daemon?: {
    autoStart?: boolean;
  };
  voiceMap?: Record<string, string>;
  mutedSources?: string[];
  utteranceTemplates?: Record<string, string>;
  mutedIssues?: string[];
}

export interface NormalizedTtsDaemonConfig {
  enabled: boolean;
  /**
   * Announce planning/work agent lifecycle events (start + finish) via TTS.
   * Default true. Set false to mute the substrate-breathing announcements
   * without disabling TTS overall.
   */
  lifecycle: boolean;
  voice: string;
  statusVoice?: string;
  volume: number;
  rate: number;
  maxChars: number;
  dropInfoWhenFull: boolean;
  daemonPort: number;
  daemonHost: string;
  daemonAutoStart: boolean;
  voiceMap: Record<string, string>;
  mutedSources: string[];
  utteranceTemplates: Record<string, string>;
  mutedIssues: string[];
}

export type WorkhorseSlot = 'expensive' | 'mid' | 'cheap';
export type ModelRef = string;
export const PARENT_MODEL_REF = 'parent';

export interface WeightedModelRef {
  model: ModelRef;
  weight: number;
}

/** Top-level role model: either a scalar model string or a weighted distribution list. */
export type RoleModelRef = ModelRef | WeightedModelRef[];
export type Role = 'plan' | 'work' | 'review' | 'test' | 'ship' | 'flywheel' | 'strike' | 'sequencer' | 'knowledge' | 'worker';

/**
 * Canonical workhorse slot list. Anything outside this set is rejected by
 * config-load validation (PAN-1048 review feedback 003 / REQ-18).
 */
export const WORKHORSE_SLOTS: readonly WorkhorseSlot[] = ['expensive', 'mid', 'cheap'] as const;

export type WorkhorsesConfig = Partial<Record<WorkhorseSlot, ModelRef>>;

export interface RoleSubConfig {
  model: ModelRef;
  effort?: RoleEffort;
}

export type RoleEffort = EffortLevel;
/** @deprecated use EFFORT_LEVELS from @overdeck/contracts */
export const ROLE_EFFORTS: readonly RoleEffort[] = EFFORT_LEVELS;
export type ReviewMode = 'quick' | 'full' | 'none';
export type FlywheelScope = 'pan-only' | 'all-tracked-projects';

export interface RoleConfig {
  model: RoleModelRef;
  /** Explicit scalar staffing model for autonomous planning dispatch. */
  autonomousModel?: RoleModelRef;
  harness?: 'claude-code' | 'pi' | 'ohmypi' | 'codex' | 'acp' | 'kimi-code' | 'opencode' | 'muse' | 'prime-agent' | 'grok' | 'antigravity';
  effort?: RoleEffort;
  mode?: ReviewMode;
  /** PAN-4433: minutes a dispatched reviewer may stay silent before recovery (review role only; default 15). */
  stallMinutes?: number;
  /**
   * Target minimum concurrent agents the role should keep launched. The
   * orchestrator MUST be aggressive about reaching this number — if the active
   * count is below `minAgents`, launching new agents is the tick's primary
   * action, not optional. For the flywheel role only.
   */
  minAgents?: number;
  /**
   * Hard ceiling on concurrent agents. The orchestrator never spawns past
   * this number, even if more work is queued.
   */
  maxAgents?: number;
  scope?: FlywheelScope;
  sub?: Record<string, RoleSubConfig>;
}

export type RolesConfig = Partial<Record<Role, RoleConfig>>;

/** PAN-4311 CPU keys live in schema-cpu.ts; PAN-5093 disk keys live in schema-disk.ts. */
export interface ResourcesConfig extends CpuResourcesYamlConfig, DiskResourcesYamlConfig {
  /** Available RAM threshold that triggers a warning state/guardrail (GiB) */
  memory_warn_gb?: number;
  /** Available RAM threshold that blocks spawns / marks critical state (GiB) */
  memory_block_gb?: number;
  /** Work-agent count threshold that triggers a warning */
  agent_warn_count?: number;
  /** Work-agent count threshold that blocks new spawns */
  agent_block_count?: number;
  /** PAN-2500: deacon memory governor — stop admitting new resumes (GiB reserve) */
  governor_soft_reserve_gb?: number;
  /** PAN-2500: deacon memory governor — start shedding (GiB reserve) */
  governor_hard_reserve_gb?: number;
  /** PAN-2500: deacon memory governor — re-admit only past this reserve; must exceed governor_soft_reserve_gb */
  governor_recovery_reserve_gb?: number;
  /** PAN-3550: deacon memory governor — warn in the activity feed at this reserve; must exceed governor_soft_reserve_gb */
  governor_watch_reserve_gb?: number;
  /** PAN-2500: cold-start footprint estimate (GiB) for a work agent with no live per-project docker-stack data yet */
  governor_footprint_default_work_gb?: number;
  /** PAN-2500: cold-start footprint estimate (GiB) for a review agent */
  governor_footprint_default_review_gb?: number;
  /** PAN-2500: cold-start footprint estimate (GiB) for a test agent */
  governor_footprint_default_test_gb?: number;
  /** PAN-3123: swap-free percentage below which new admissions stop */
  governor_swap_soft_free_percent?: number;
  /** PAN-3123: swap-free percentage required before admissions resume */
  governor_swap_recovery_free_percent?: number;
  /** PAN-3123: memory PSI full avg10 threshold that permits shedding */
  governor_psi_full_shed_avg10?: number;
  /** PAN-3754: memory PSI full avg10 below which a held governor can re-admit early */
  governor_psi_calm_readmit_avg10?: number;
  /** PAN-3754: continuous calm-PSI duration required for early re-admission */
  governor_psi_calm_window_ms?: number;
  /** PAN-3344: hold admissions at or above this one-minute load per core */
  governor_cpu_soft_load_per_core?: number;
  /** PAN-3344: re-admit only below this load per core; must be lower than soft */
  governor_cpu_recovery_load_per_core?: number;
}

export interface IssuesConfig {
  /** Days of recently updated closed GitHub issues to fetch. */
  closed_window_days?: number;
}

export interface TelemetryConfig {
  enabled?: boolean;
  /**
   * PAN-4264: opt in to a pseudonymous `operatorHash` on every event, so one
   * operator's installs can be grouped (a salted hash of the GitHub user id).
   */
  operator_grouping?: boolean;
  /** PAN-4264: PostHog personal API key for `pan doctor github-quota`'s remote view. */
  posthog_read_key?: string;
  /** PAN-4264: PostHog project id for the doctor remote view. */
  posthog_project_id?: string;
}

/**
 * Dashboard UI behavior. Two independent theme axes live here:
 * dark/light color scheme is tracked separately in `~/.overdeck/ui-theme.json`;
 * the Overdeck Theme design language (Ledger vs Broadsheet) is `theme` below.
 */
export interface UiConfig {
  /**
   * Command template for "Open in editor", with `{path}` substituted — e.g.
   * `cursor {path}` or `code {path}`. Unset hides the editor entry entirely.
   */
  open_in_editor_command?: string;
  /** Overdeck Theme design language. Defaults to 'broadsheet' when unset. */
  theme?: DesignLanguage;
  /** Selected color theme id per mode (PAN-4644). Unset means the built-in for that mode. */
  color_theme?: { light?: string; dark?: string };
}

export type { DesignLanguage };

/**
 * Complete configuration structure (YAML schema)
 */
export type SwarmMode = 'off' | 'auto' | 'always';
export interface SwarmPolicyConfig {
  mode: SwarmMode;
  maxSlots: number;
  autoAdvance: boolean;
}

export interface YamlConfig {
  /** Automatic swarm-selection policy. */
  swarm?: Partial<SwarmPolicyConfig>;
  /** Model configuration */
  models?: {
    /** Provider enable/disable and API keys */
    providers?: Partial<Record<ConfigurableProvider, ProviderConfig | boolean>> & { custom?: Record<string, YamlGatewayConfig> }; // custom: PAN-8204, global layer only

    /** Gemini thinking level (1-4) */
    gemini_thinking_level?: 1 | 2 | 3 | 4;

    /** Persisted default conversation model (overrides dynamic provider-based selection) */
    default_conversation_model?: ModelId;
    /** Model for the Command Deck status review (default: claude-sonnet-5-5, PAN-4160) */
    status_review_model?: ModelId;

    /** Anthropic substitute for an unmapped model whose provider is disabled (model-fallback.ts) */
    provider_fallback_model?: ModelId;
  };

  /** OpenRouter-specific configuration */
  openrouter?: {
    /** Favorite model IDs to show in ModelPicker */
    favorites?: string[];
  };

  /** Planning depth defaults for pan start on unplanned issues. */
  planning?: PlanningConfig;

  /** Legacy API keys (for backward compatibility) */
  api_keys?: Partial<Record<ApiKeyName, string>>;

  /** Tracker API keys (override environment variables) */
  tracker_keys?: {
    linear?: string;
    github?: string;
    gitlab?: string;
    rally?: string;
    jira?: string;
    jira_email?: string;
    jira_base_url?: string;
  };

  user_access?: string[]; // PAN-7850: read by user-access.ts, only from an other home's own file

  /** Shadow mode configuration */
  shadow?: ShadowConfig;

  /** tmux runtime configuration */
  tmux?: TmuxConfig;

  terminal?: { backend?: TerminalBackendName }; // D10; unset auto-selects (terminal-backends/select.ts)

  /** Local Ollama endpoint used by `ollama:<tag>` models (PAN-1641). */
  ollama?: YamlOllamaConfig;
  jev?: import('./jev.js').YamlJevConfig;
  security?: import('./semgrep.js').YamlSecurityConfig;
  computer_use?: import('./computer-use.js').YamlComputerUseConfig;
  integrations?: import('./integrations.js').YamlIntegrationsConfig; // PAN-6147, global layer only
  browser?: import('./browser.js').YamlBrowserConfig; // PAN-6037, global layer only
  delegation_log?: import('./delegation-log.js').YamlDelegationLogConfig; // PAN-8211, global layer only
  github_reader?: import('../github-state/config.js').YamlGitHubReaderConfig; // PAN-6698, global layer only
  network?: import('../network/config.js').YamlNetworkConfig; // PAN-7396, global layer only

  /** Conversation-specific configuration */
  conversations?: ConversationsConfig;

  /** Overdeck docs RAG configuration */
  docs?: DocsConfig;

  /** Semantic conversation search configuration (Phase 2 palette) */
  conversationSearch?: ConversationSearchConfig;

  /** Durable memory extraction and retrieval configuration */
  memory?: MemoryConfig;

  /** Background AI feature toggles + low-cost master switch (PAN-1583) */
  background_ai?: BackgroundAiConfig;

  /** Memory-first compliance audit configuration */
  compliance?: ComplianceConfig;

  /** Knowledge registry population configuration */
  registry?: FeatureRegistryConfig;

  /** OKF/knowledge-agent behavior */
  knowledge?: KnowledgeConfig;

  /** Context-layer distribution configuration (bundled-rule gating) */
  context?: ContextConfig;

  /** Multi-tool sync configuration */
  tools?: {
    /**
     * Additional AI tools to sync skills to.
     * Supported: 'cursor' | 'codex' | 'windsurf' | 'cline' | 'copilot' | 'aider'
     * Per-project .pan.yaml values merge additively with global config.
     */
    also_sync?: string[];
  };

  /** Agent behavior configuration */
  agents?: {
    /** Caveman compressed output mode configuration */
    caveman?: CavemanConfig;
    /** RTK Bash output compression configuration */
    rtk?: RtkConfig;
    isolation?: import('./schema-agent-isolation.js').AgentIsolationConfig;
  };

  /** TTS configuration */
  tts?: TtsDaemonConfig & {
    summarizer?: TtsSummarizerConfig;
  };

  /** Needs-you push to phones (PAN-2354) */
  push?: import('./push-config.js').PushYamlConfig;

  /** Overdeck MCP for managed agents (PAN-4927) */
  mcp?: import('./mcp-config.js').McpYamlConfig;

  /** Workhorse model slots for role model indirection. */
  workhorses?: WorkhorsesConfig;

  /** Role-specific model and harness configuration. */
  roles?: RolesConfig;

  /** Tiered bead execution configuration. */
  tiered_execution?: Partial<TieredExecutionConfig>;

  /** Resource thresholds for dashboard health + spawn guardrails */
  resources?: ResourcesConfig;

  /** Dashboard issue-fetch behavior */
  issues?: IssuesConfig;

  /** Anonymous product telemetry configuration. */
  telemetry?: TelemetryConfig;

  /** Dashboard UI behavior (PAN-3331). */
  ui?: UiConfig;

  /** Experimental, opt-in features. Each flag is research-preview and may be removed. */
  experimental?: ExperimentalConfig;

  /**
   * Claude Code spawn behavior.
   *
   * `permissionMode: 'auto'` (default for new installations) emits
   * `--permission-mode default` and relies on the auto-approve hooks; `'bypass'`
   * emits `--permission-mode bypassPermissions` (the standalone
   * `--dangerously-skip-permissions` flag was removed). Override per-invocation
   * with `--yolo` / `--no-yolo` / `PAN_YOLO`.
   */
  claude?: {
    permissionMode?: 'auto' | 'bypass';
  };

  /**
   * Codex spawn behavior for conversation sessions (TUI mode).
   *
   * 'read-only'   — approval_policy=on-request + sandbox_mode=read-only:
   *                 Codex can browse files but asks before any write or command.
   * 'workspace'   — approval_policy=on-request + sandbox_mode=workspace-write (default):
   *                 Codex works freely inside the cwd, asks before going outside or using the network.
   * 'auto-review' — approval_policy=on-request + approvals_reviewer=auto_review + sandbox_mode=workspace-write:
   *                 A sub-agent reviews and auto-answers approval requests instead of prompting the user.
   * 'full-access' — approval_policy=never + sandbox_mode=danger-full-access:
   *                 No approval prompts; full filesystem and network access.
   */
  codex?: {
    permissionMode?: 'read-only' | 'workspace' | 'auto-review' | 'full-access';
    transport?: 'app-server' | 'tui';
  };

  /**
   * Agent Client Protocol spawn behavior.
   *
   * 'auto' automatically selects advertised allow or reject outcomes. 'prompt'
   * is reserved for the AskUserQuestion permission follow-up.
   */
  acp?: {
    permissionMode?: 'auto';
    kimi?: {
      binaryPath?: string;
    };
  };

  /**
   * Native Kimi Code CLI spawn behavior. The `kimi` binary installs to
   * ~/.kimi-code/bin and is not added to PATH, so the configured path matters.
   */
  kimiCode?: {
    binaryPath?: string;
  };

  /** Remote work-agent provisioning settings (dashboard-editable subset). */
  remote?: RemoteConfig;

  /** Dashboard access settings (PAN-4435). */
  dashboard?: DashboardYamlConfig;
  harnesses?: HarnessesYamlConfig;
  display?: import('../currency/display-config.js').YamlDisplayConfig; // PAN-6010
  usage?: import('../plan-usage/config.js').YamlPlanUsageConfig; // PAN-6054
}

/**
 * Experimental, opt-in feature flags. All default to false.
 *
 * Flags here gate research-preview features that may break or be removed in future
 * releases. Code paths gated by these flags must always degrade silently to the
 * existing default behaviour when the flag is off.
 */
export interface ExperimentalConfig {
  /** Show experimental dashboard surfaces in navigation and direct routes. */
  experimentalFeatures?: boolean;
  /**
   * Use Claude Code Channels (research-preview MCP capability) for prompt delivery
   * to eligible work agents. When enabled, eligible agents receive prompts via a
   * per-agent MCP bridge over a Unix socket; ineligible agents and all non-work
   * delivery sites continue to use tmux send-keys. Default: false.
   */
  claudeCodeChannels?: boolean;
  claudeCodeChannelsMcp?: boolean;
  /** Render dashboard chat markdown with Streamdown instead of ReactMarkdown. */
  streamdownRenderer?: boolean;
  /**
   * Show the advanced harness selector and all explicit harness/model choices in
   * dashboard model pickers. Default false: pickers use each provider's default
   * harness and hide the permutation matrix.
   */
  showHarnessModelPermutations?: boolean;
}

/**
 * Valid caveman intensity modes for agents.
 * Maps to CAVEMAN_DEFAULT_MODE env var values recognised by caveman-config.js.
 */
export type CavemanMode = 'off' | 'lite' | 'full' | 'ultra' | 'review' | 'disabled';

/**
 * Caveman hook configuration.
 *
 * Controls whether autonomous agents use the caveman compressed-output hooks to
 * reduce output tokens ~65-75% without losing technical accuracy.
 *
 * Example (~/.overdeck/config.yaml):
 *   agents:
 *     caveman:
 *       enabled: true
 *       ab_test: false
 *       work: full
 *       review: review
 *       test: full
 *       merge: full
 */
export interface CavemanConfig {
  /** Master switch — set to false to disable caveman globally with zero workspace changes */
  enabled?: boolean;
  /**
   * A/B testing mode — randomly assigns new workspaces to enabled/disabled at creation.
   * The variant is stored in workspace metadata and propagated to cost events.
   */
  ab_test?: boolean;
  /** Intensity for work agents (default: 'full') */
  work?: CavemanMode;
  /** Intensity for review agents (default: 'review') */
  review?: CavemanMode;
  /** Intensity for test agents (default: 'full') */
  test?: CavemanMode;
  /** Intensity for merge agents (default: 'full') */
  merge?: CavemanMode;
}

export interface RtkConfig {
  enabled?: boolean;
}

/**
 * Normalized shadow configuration
 */
export interface NormalizedShadowConfig {
  /** Global shadow mode enabled */
  enabled: boolean;

  /** Per-tracker overrides */
  trackers: {
    linear: boolean;
    github: boolean;
    gitlab: boolean;
    rally: boolean;
  };
}

/**
 * Normalized configuration (after loading and merging)
 */
export interface NormalizedConfig {
  /** Automatic swarm-selection policy. Off is the safe built-in default. */
  swarm: SwarmPolicyConfig;
  /** Context-layer distribution: bundled-rule opt-out map (PAN-3658). */
  context: NormalizedContextConfig;
  /** tmux runtime configuration */
  tmux: {
    configMode: TmuxConfigMode;
  };

  terminal: { backend?: TerminalBackendName }; // D10; unset means auto-select

  /** Local Ollama endpoint and the context window an Overdeck-started serve gets (PAN-1641). */
  ollama: NormalizedOllamaConfig;
  jev: import('./jev.js').NormalizedJevConfig;
  security: import('./semgrep.js').NormalizedSecurityConfig;
  computerUse: import('./computer-use.js').NormalizedComputerUseConfig;
  integrations: import('./integrations.js').NormalizedIntegrationsConfig;
  browser?: import('./browser.js').NormalizedBrowserConfig; // PAN-6037; unset = DEFAULT_NORMALIZED_BROWSER
  delegationLog?: import('./delegation-log.js').NormalizedDelegationLogConfig; // PAN-8211; unset = the default
  githubReader: import('../github-state/config.js').NormalizedGitHubReaderConfig;
  network: import('../network/config.js').NormalizedNetworkConfig;

  customGateways?: NormalizedGateways; // PAN-8204; unset = NO_GATEWAYS

  /** Enabled providers */
  enabledProviders: Set<ModelProvider>;

  /** API keys by provider */
  apiKeys: Partial<Record<ApiKeyName, string>>;

  /** Provider auth mode (subscription vs api-key) by provider */
  providerAuth: Partial<Record<ModelProvider, AuthMode>>;

  /** Provider subscription plan by provider */
  providerPlan: Partial<Record<ModelProvider, SubscriptionPlan>>;

  /** Default harness by provider. Role/request harnesses override these defaults. */
  providerHarnesses: Partial<Record<ModelProvider, RuntimeName>>;

  /** The antigravity harness's credential from models.providers.google.antigravity_auth (PAN-6434). Unset = automatic. */
  antigravityAuth?: AntigravityAuthSetting;

  /** OpenRouter favorite model IDs (shown in ModelPicker) */
  openrouterFavorites: string[];

  /** Default planning depth for pan start on unplanned issues. */
  planning?: NormalizedPlanningConfig;

  /** Optional workhorse model slots used by role model references. */
  workhorses?: WorkhorsesConfig;

  /** Optional role model/harness configuration. */
  roles?: RolesConfig;

  /** Tiered bead execution configuration, normalized and validated. */
  tieredExecution: ValidatedTieredExecutionConfig;

  /** PAN-2395: set when the configured tiered_execution block failed
   * validation at load time. Tiered staffing is disabled (tieredExecution is
   * the disabled default) and surfaces read this to warn the operator;
   * nothing else may throw over it. */
  tieredExecutionInvalid?: { reason: string };

  /** Gemini thinking level */
  geminiThinkingLevel: 1 | 2 | 3 | 4;

  /** Persisted default conversation model (overrides dynamic provider-based selection) */
  defaultConversationModel?: ModelId;
  /** The helper models as config.yaml names them, for Settings (PAN-8044); `conversations.*` holds the ids that run. */
  chosenModels?: { compactionModel?: ModelId; titleModel?: ModelId; handoffAuthorModel?: ModelId };
  /** Command Deck status-review model; documented default in defaults.ts (PAN-4160) */
  statusReviewModel: ModelId;

  /** models.provider_fallback_model: Anthropic substitute for an unmapped model whose provider is disabled */
  providerFallbackModel: ModelId;

  /** Tracker API keys */
  trackerKeys: {
    linear?: string;
    github?: string;
    gitlab?: string;
    rally?: string;
    jira?: string;
    jiraEmail?: string;
    jiraBaseUrl?: string;
  };

  /** Conversation-specific behavior */
  conversations: {
    compactionModel: ModelId;
    manualCompactMode: ManualCompactMode;
    richCompaction: boolean;
    titleModel: ModelId;
    /** Fork-summary model when the fork request names none (PAN-4160). */
    forkSummaryModel: ModelId;
    /** No literal default (PAN-3860). Unset means the source conversation's
     * own model writes the handoff, resolved in
     * conversations/handoff-author-model.ts (PAN-7121). */
    handoffAuthorModel?: ModelId;
    watchDirs: string[];
    scanMaxParallel: number | null;
    embeddings: boolean;
    embeddingProvider: 'openai' | 'voyage' | 'ollama';
    embeddingModel: string;
    embeddingAutoOnDeep: boolean;
    enrichment: {
      quickModel: string | null;
      deepModel: string | null;
      maxParallel: number;
      costConfirmThreshold: number;
    };
  };

  /** Overdeck docs RAG behavior */
  docs: NormalizedDocsConfig;

  /** Semantic conversation search configuration (Phase 2 palette) */
  conversationSearch: NormalizedConversationSearchConfig;

  /** Durable memory extraction and retrieval configuration */
  memory: {
    extraction: {
      provider?: 'anthropic' | 'cliproxy' | 'claude-cli';
      model?: string;
      perDayCostCapUsd?: number;
      fallbackChain: Array<{ provider: 'anthropic' | 'cliproxy' | 'claude-cli'; model: string }>;
    };
    observationsEnabled: boolean;
    promptTimeInjectionEnabled: boolean;
    knowledgeIndexEnabled: boolean;
    rollupPendingThreshold: number;
    sidebarRefreshIntervalMs: number;
    workerConcurrency: number;
  };

  /** Background AI feature toggles + low-cost master switch (PAN-1583) */
  backgroundAi: {
    /** Low-cost master switch: when true, all optional background AI is off. */
    cheapMode: boolean;
    /** Per-feature enablement, consulted by `isBackgroundFeatureEnabled`. */
    features: Record<BackgroundAiFeature, boolean>;
  };

  /** Memory-first compliance audit configuration */
  compliance: NormalizedComplianceConfig;

  /** Knowledge registry population configuration */
  registry: NormalizedFeatureRegistryConfig;

  /** OKF/knowledge-agent behavior */
  knowledge: NormalizedKnowledgeConfig;

  /** Shadow mode configuration */
  shadow: NormalizedShadowConfig;

  /** Caveman compressed output configuration (normalised, never undefined) */
  caveman: NormalizedCavemanConfig;

  /** RTK Bash output compression configuration (normalised, never undefined) */
  rtk: NormalizedRtkConfig;

  /** TTS daemon configuration (normalised, never undefined) */
  tts: NormalizedTtsDaemonConfig;

  /** Needs-you push configuration (PAN-2354; normalised, never undefined) */
  push: import('./push-config.js').NormalizedPushConfig;

  /** Overdeck MCP (PAN-4927; normalised, never undefined) */
  mcp: import('./mcp-config.js').NormalizedMcpConfig;

  /** TTS summarizer configuration (normalised, never undefined) */
  ttsSummarizer: {
    enabled: boolean;
    model: ModelId;
    batchWindowSeconds: number;
  };

  /** Resource thresholds (normalised, never undefined); PAN-4311 CPU fields in schema-cpu.ts; PAN-5093 disk fields in schema-disk.ts */
  resources: CpuResourcesConfig & DiskResourcesConfig & {
    memoryWarnGb: number;
    memoryBlockGb: number;
    agentWarnCount: number;
    agentBlockCount: number;
    /** PAN-2500: deacon memory governor reserves, GiB. recoveryReserveGb > softReserveGb always. */
    governorSoftReserveGb: number;
    governorHardReserveGb: number;
    governorRecoveryReserveGb: number;
    /** PAN-3550: activity-feed warn reserve, GiB. Always normalized above governorSoftReserveGb. */
    governorWatchReserveGb: number;
    /** PAN-2500: cold-start per-role footprint defaults, GiB (used when no live per-project stack data exists). */
    governorFootprintDefaultWorkGb: number;
    governorFootprintDefaultReviewGb: number;
    governorFootprintDefaultTestGb: number;
    /** PAN-3123: swap runway and PSI shedding thresholds. */
    governorSwapSoftFreePercent: number;
    governorSwapRecoveryFreePercent: number;
    governorPsiFullShedAvg10: number;
    governorPsiCalmReadmitAvg10: number;
    governorPsiCalmWindowMs: number;
    /** PAN-3344: CPU runway thresholds. Lower load is healthier. */
    governorCpuSoftLoadPerCore: number;
    governorCpuRecoveryLoadPerCore: number;
  };

  /** Dashboard issue-fetch behavior, normalised (always defined). */
  issues: {
    closedWindowDays: number;
  };

  /** Anonymous product telemetry configuration, normalised (always defined). */
  telemetry: Required<Pick<TelemetryConfig, 'enabled' | 'operator_grouping'>> & Pick<TelemetryConfig, 'posthog_read_key' | 'posthog_project_id'>;

  /** Dashboard UI behavior, normalised (always defined; null when unset). */
  ui: { openInEditorCommand: string | null; theme: DesignLanguage; colorTheme: { light: string | null; dark: string | null } };

  /** Experimental flag values, normalised (always defined, never undefined). */
  experimental: NormalizedExperimentalConfig;

  /** Permission-mode for spawned Claude Code agents. Always defined; defaults to 'auto'. */
  claude: {
    permissionMode: 'auto' | 'bypass';
  };

  /** Permission-mode and transport for Codex sessions. Always defined. */
  codex: {
    permissionMode: 'read-only' | 'workspace' | 'auto-review' | 'full-access';
    transport: 'app-server' | 'tui';
  };

  /** ACP permission mode and provider-specific process settings. */
  acp: {
    permissionMode: 'auto';
    kimi?: {
      binaryPath?: string;
    };
  };

  /** Native Kimi Code CLI process settings. */
  kimiCode: {
    binaryPath?: string;
  };

  /** Remote work-agent provisioning settings surfaced by the dashboard. */
  remote?: NormalizedRemoteConfig;

  /** Dashboard access settings (PAN-4435). */
  dashboard?: NormalizedDashboardConfig;
  harnesses: NormalizedHarnessesConfig;
}

/**
 * Normalized experimental flags — every flag has a concrete boolean value.
 */
export interface NormalizedExperimentalConfig {
  /** Whether experimental dashboard surfaces are visible. */
  experimentalFeatures: boolean;
  /** Whether Claude Code Channels prompt delivery is enabled for eligible work agents. */
  claudeCodeChannels: boolean;
  /** Whether legacy Claude Code Channels MCP wiring is enabled for new spawns. */
  claudeCodeChannelsMcp: boolean;
  /** Whether dashboard chat markdown renders through Streamdown. */
  streamdownRenderer: boolean;
  /** Whether model pickers expose explicit harness/model permutations. */
  showHarnessModelPermutations: boolean;
}

/**
 * Normalized caveman configuration — all fields resolved to their effective values.
 */
export interface NormalizedCavemanConfig {
  /** Whether caveman hooks are active for new workspaces */
  enabled: boolean;
  /** A/B testing mode active */
  abTest: boolean;
  /** Per-agent-type intensity (already resolved, never undefined) */
  modes: {
    work: CavemanMode;
    review: CavemanMode;
    test: CavemanMode;
    merge: CavemanMode;
  };
}

export interface NormalizedRtkConfig {
  enabled: boolean;
}

export type RuntimeConversationsConfig = NormalizedConfig['conversations'] & {
  apiKeys?: NormalizedConfig['apiKeys'];
  enabledProviders?: NormalizedConfig['enabledProviders'];
};

/**
 * Config load result
 */
export interface ConfigLoadResult {
  /** Normalized configuration */
  config: NormalizedConfig;
}
