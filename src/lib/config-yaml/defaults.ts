import { join } from 'path';
import { homedir, totalmem } from 'os';
import { defaultBackgroundAiFeatures } from '../background-ai/registry.js';
import { OVERDECK_HOME } from '../paths.js';
import { DEFAULT_TIERED_EXECUTION_CONFIG } from '../agents/tier-table.js';
import { cloneRoles, DEFAULT_ROLES, DEFAULT_WORKHORSES } from './roles.js';
import { computeGovernorReserveDefaultsGb, computeSpawnMemoryThresholdDefaultsGb } from './governor-reserves.js';
import type { NormalizedConfig } from './schema.js';
import { DEFAULT_NORMALIZED_OLLAMA } from './ollama.js';
import { DEFAULT_NORMALIZED_GITHUB_READER } from '../github-state/config.js';
import { DEFAULT_NORMALIZED_JEV } from './jev.js';
import { DEFAULT_NORMALIZED_SECURITY } from './semgrep.js';
import { DEFAULT_NORMALIZED_COMPUTER_USE } from './computer-use.js';
import { cloneIntegrationsConfig, DEFAULT_NORMALIZED_INTEGRATIONS } from './integrations.js';
import { defaultPushConfig } from './push-config.js';
import { defaultMcpConfig } from './mcp-config.js';

/**
 * PAN-2500: default deacon memory-governor reserves as fractions of total RAM,
 * with absolute floors (small boxes still get a workable reserve). PAN-4267
 * additionally caps each reserve at a share of RAM so a small host (e.g. an
 * 8-16 GB Mac) never gets a recovery reserve at or above its total memory.
 * Computed once at module load — totalmem() is stable for the process lifetime.
 */
const GOVERNOR_RESERVE_DEFAULTS_GB = computeGovernorReserveDefaultsGb(totalmem() / (1024 ** 3));

// PAN-4267: spawn guardrail memory thresholds scaled the same way so a small
// host doesn't get a permanent "RAM tight" warning that blocks agent starts.
const SPAWN_MEMORY_THRESHOLD_DEFAULTS_GB = computeSpawnMemoryThresholdDefaultsGb(totalmem() / (1024 ** 3));

export const DEFAULT_DOCS_TRIGGER_REGEXES = [
  'pan',
  'overdeck',
  'cloister',
  'deacon',
  'workspace',
  'specialist',
  'harness',
  'vbrief',
  'workhorse',
];

export const DEFAULT_CONFIG: NormalizedConfig = {
  swarm: { mode: 'off', maxSlots: 3, autoAdvance: true },
  context: { rules: {}, autoSync: true },
  tmux: {
    configMode: 'managed',
  },
  // PAN-3917 D10: unset means auto-select — herdr when its binary and the
  // 'overdeck' session socket are present, else tmux with a diagnostic
  // (src/lib/terminal-backends/select.ts).
  terminal: {},
  // PAN-1641: a local Ollama server on the default port, and the context window
  // Overdeck asks for when it starts `ollama serve` itself. 64K is the smallest
  // window a work agent's first prompt comfortably fits in.
  ollama: { ...DEFAULT_NORMALIZED_OLLAMA },
  // PAN-4369: Jev is off until some layer has a `jev:` block; there is no default model.
  jev: { ...DEFAULT_NORMALIZED_JEV },
  // PAN-4585: Semgrep support is off until security.semgrep.enabled is true.
  security: { semgrep: { ...DEFAULT_NORMALIZED_SECURITY.semgrep } },
  computerUse: { ...DEFAULT_NORMALIZED_COMPUTER_USE }, // PAN-5452: desktop control is off until the operator turns it on
  // PAN-6147, PAN-6507, PAN-6509: Linear, GitHub and Rally delegation are off until the operator turns them on.
  integrations: cloneIntegrationsConfig(DEFAULT_NORMALIZED_INTEGRATIONS),
  githubReader: { ...DEFAULT_NORMALIZED_GITHUB_READER }, // PAN-6698: the GitHub state store runs in shadow
  enabledProviders: new Set(['anthropic']), // Only Anthropic by default
  // Seeded conversation-model default for brand-new installs (operator
  // decision, 2026-07-12): the new-conversation picker must never be empty.
  // This is the explicit product default, shown and changeable in Settings —
  // a user-set models.default_conversation_model always overrides it.
  defaultConversationModel: 'claude-sonnet-5-5',
  // PAN-4160: documented default for the Command Deck status review
  // (`models.status_review_model`); replaces a literal in command-deck.ts.
  statusReviewModel: 'claude-sonnet-5-5',
  // models.provider_fallback_model: the Anthropic model substituted when a
  // selected model's provider is disabled and the model has no explicit entry
  // in FALLBACK_MAP (src/lib/model-fallback.ts). Sonnet, not Opus, to keep the
  // silent substitute's cost reasonable.
  providerFallbackModel: 'claude-sonnet-5-5',
  apiKeys: {},
  providerAuth: {},
  providerPlan: {},
  providerHarnesses: {},
  openrouterFavorites: [],
  workhorses: { ...DEFAULT_WORKHORSES },
  roles: cloneRoles(DEFAULT_ROLES),
  tieredExecution: { ...DEFAULT_TIERED_EXECUTION_CONFIG },
  geminiThinkingLevel: 3,
  trackerKeys: {},
  conversations: {
    compactionModel: 'claude-haiku-5-5',
    manualCompactMode: 'claude-code',
    richCompaction: true,
    titleModel: 'claude-haiku-5-5',
    // PAN-4160: the one documented default for fork summaries (replaces two
    // disagreeing literals in conversation-forks.ts and summary-fork.ts). A
    // fork summary serializes the whole conversation in one shot, so it needs
    // a 1M-context model.
    forkSummaryModel: 'claude-sonnet-5-5',
    // PAN-3860: deliberately no default here (unlike compactionModel/
    // titleModel above) — the previous default lived as a private literal in
    // summary-fork.ts, which is exactly the hardcoded-fallback pattern the
    // repo bans. Leaving this unset means an operator who hasn't configured
    // `conversations.handoff_author_model` gets a loud failure from
    // `pan handoff`, not a silently-chosen model.
    watchDirs: ['~/Projects'],
    scanMaxParallel: null,
    embeddings: false,
    embeddingProvider: 'openai',
    embeddingModel: 'text-embedding-3-small',
    embeddingAutoOnDeep: true,
    enrichment: {
      quickModel: null,
      deepModel: null,
      maxParallel: 4,
      costConfirmThreshold: 1.00,
    },
  },
  docs: {
    enabled: true,
    promptInjectionEnabled: true,
    cliEnabled: true,
    trigger: {
      regexes: DEFAULT_DOCS_TRIGGER_REGEXES,
      caseSensitive: false,
    },
    corpus: {
      docs: true,
      skills: true,
      rules: true,
      claudeMd: true,
      prds: false,
      prdStatuses: ['active', 'planned'],
      maxChunkTokens: 500,
    },
    budget: {
      injectionRate: 1,
      turnWindow: 10,
      maxTokensPerInjection: 3000,
      maxChunksPerInjection: 5,
      bypassClassifierThreshold: 0.85,
    },
    embedding: {
      provider: 'local',
      model: 'gte-small',
      dimensions: 384,
    },
    classifier: {
      enabled: false,
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      threshold: 0.85,
      timeoutMs: 1500,
    },
  },
  conversationSearch: {
    enabled: true,
    provider: 'openai',
    model: 'text-embedding-3-small',
    apiKeyRef: undefined,
    dbPath: join(homedir(), '.overdeck', 'conversations', 'embeddings.db'),
  },
  memory: {
    extraction: {
      fallbackChain: [],
    },
    observationsEnabled: true,
    promptTimeInjectionEnabled: true,
    knowledgeIndexEnabled: true,
    rollupPendingThreshold: 4,
    sidebarRefreshIntervalMs: 10_000,
    workerConcurrency: 4,
  },
  backgroundAi: {
    // PAN-1589: off by default — background AI stays gated until the user opts in.
    cheapMode: true,
    features: defaultBackgroundAiFeatures(),
  },
  compliance: {
    mode: 'advisory',
  },
  registry: {
    classification: {
      enabled: true,
      provider: 'cliproxy',
      model: 'gpt-4.1-nano',
      perDayCostCapUsd: 1,
    },
  },
  knowledge: {
    postMergeAutoRetro: false,
  },
  shadow: {
    enabled: false,
    trackers: {
      linear: false,
      github: false,
      gitlab: false,
      rally: false,
    },
  },
  caveman: {
    enabled: false,
    abTest: false,
    modes: {
      work: 'full',
      review: 'review',
      test: 'full',
      merge: 'full',
    },
  },
  rtk: {
    enabled: false,
  },
  tts: {
    enabled: false,
    lifecycle: true,
    voice: '',
    volume: 1,
    rate: 1,
    maxChars: 140,
    dropInfoWhenFull: true,
    daemonPort: 8787,
    daemonHost: '127.0.0.1',
    daemonAutoStart: false,
    voiceMap: {},
    mutedSources: [],
    utteranceTemplates: {},
    mutedIssues: [],
  },
  push: defaultPushConfig(),
  mcp: defaultMcpConfig(),
  ttsSummarizer: {
    enabled: false,
    model: 'gpt-5.4-mini',
    batchWindowSeconds: 15,
  },
  resources: {
    memoryWarnGb: SPAWN_MEMORY_THRESHOLD_DEFAULTS_GB.warnGb,
    memoryBlockGb: SPAWN_MEMORY_THRESHOLD_DEFAULTS_GB.blockGb,
    agentWarnCount: 8,
    agentBlockCount: 10,
    governorSoftReserveGb: GOVERNOR_RESERVE_DEFAULTS_GB.soft,
    governorHardReserveGb: GOVERNOR_RESERVE_DEFAULTS_GB.hard,
    governorRecoveryReserveGb: GOVERNOR_RESERVE_DEFAULTS_GB.recovery,
    governorWatchReserveGb: GOVERNOR_RESERVE_DEFAULTS_GB.watch,
    // PAN-2500: cold-start footprint defaults — work agents carry a docker
    // workspace stack + build tooling, review/test specialists are lighter.
    governorFootprintDefaultWorkGb: 2,
    governorFootprintDefaultReviewGb: 1,
    governorFootprintDefaultTestGb: 1,
    governorSwapSoftFreePercent: 25,
    governorSwapRecoveryFreePercent: 50,
    governorPsiFullShedAvg10: 1,
    governorPsiCalmReadmitAvg10: 0.05,
    governorPsiCalmWindowMs: 600_000,
    governorCpuSoftLoadPerCore: 1.5,
    governorCpuRecoveryLoadPerCore: 1,
    dashboardCpuWeight: 1000,
    verificationCpuWeight: 20,
    agentNice: 10,
    laneNice: 15,
    governorCpuPsiHoldAvg60: 50,
    governorCpuPsiRecoveryAvg60: 25,
    governorCpuHoldDispatch: false,
    qualityGateSlots: 2,
    qualityGatePsiStartAvg10: 25,
    qualityGateCpuBypassMinutes: 10,
    qualityGateStarvationMinutes: 15,
    diskWarnGb: 5,
    diskCriticalGb: 2,
  },
  issues: {
    closedWindowDays: 14,
  },
  telemetry: {
    enabled: true,
    operator_grouping: false,
  },
  ui: {
    openInEditorCommand: null,
    theme: 'broadsheet',
    colorTheme: { light: null, dark: null },
  },
  experimental: {
    experimentalFeatures: false,
    claudeCodeChannels: false,
    claudeCodeChannelsMcp: false,
    streamdownRenderer: false,
    showHarnessModelPermutations: false,
  },
  claude: {
    // 'auto' is the default for new installations (PAN-5151, 2026-11-11). Existing
    // installations were pinned to their previous 'bypass' default by
    // claude-permission-mode-pin.ts; launches refuse 'auto' when the auto-approve
    // hook cannot be registered (hook-readiness.ts ensureAutoApproveHookReady).
    permissionMode: 'auto',
  },
  codex: {
    permissionMode: 'auto-review',
    transport: 'app-server',
  },
  acp: {
    permissionMode: 'auto',
  },
  kimiCode: {},
  harnesses: { autoUpdate: true },
};

/**
 * Path to global config file
 */
export const GLOBAL_CONFIG_PATH = join(OVERDECK_HOME, 'config.yaml');
