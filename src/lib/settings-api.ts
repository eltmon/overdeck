/**
 * Settings API Adapter
 *
 * Provides API-compatible interface for settings management.
 * Converts between YAML config format and frontend API format.
 */
export { getAvailableModelsApi } from './settings-model-catalog.js';
import { chmod, readFile, writeFile } from 'fs/promises';
import { parseDocument } from 'yaml';
import {
  DEFAULT_CONFIG,
  DEFAULT_ROLES,
  DEFAULT_WORKHORSES,
  PARENT_MODEL_REF,
  loadConfigSync,
  getGlobalConfigPath, rawSecretReferences, fileHeldSecrets, withoutEnvironmentOnlySecrets,
  clearConfigCache,
  mergeConfigs,
  RETIRED_SUB_ROLES,
  type YamlConfig,
  type ModelRef,
  type RoleConfig,
  type RolesConfig,
  type WeightedModelRef,
  type WorkhorsesConfig,
  type WorkhorseSlot,
  type ConversationSearchConfig,
  type ProviderConfig,
  type DesignLanguage,
} from './config-yaml.js';
import { ModelId } from './settings.js';
import type { Role } from './agents/role.js';
import { tieredExecutionConfigForSave, validateTieredExecutionSettings, type ApiTieredExecutionConfig } from './settings-api-tiered-execution.js';
import { validateHarnessesSettings, type ApiHarnessesConfig } from './settings-api-harnesses.js';
import { mergeApiTelemetrySettings, telemetrySettingsFromConfig, validateApiTelemetryConfig, type ApiTelemetryConfig } from './settings-api-telemetry.js';
import { jevToggleProblems } from './jev/settings-validation.js';
import type { RuntimeName } from './runtimes/types.js';
import { getBuiltInDefaultHarness } from './providers.js';
import { applyGatewayEntries, finishGatewaySave, gatewayChanges, gatewaySettingsFromConfig, storeGatewayKeys, validateGatewaySettings, type ApiGateways, type GatewayChanges } from './settings-api-gateways.js';
import { isUsableGatewayModelId } from './config-yaml/gateways.js';
import { isGatewayModel, parseGatewayModel } from './fleet/gateway-model-id.js';
import { GEMINI_ANTIGRAVITY_ONLY_REASON } from './antigravity-models.js';
import { defaultBackgroundAiFeatures, type BackgroundAiFeature } from './background-ai/registry.js';
import { hasModelCapability, MODEL_DEPRECATIONS, resolveModelId } from './model-capabilities.js';
import { DESIGN_LANGUAGE_RULE, isDesignLanguage, isEffortLevel, KNOWN_HARNESSES, restoreMaskedSecrets } from '@overdeck/contracts';
import { effortConfigErrors } from './agents/effort-support.js';
import { synchronizeAnalyticsServices } from './telemetry/service.js';
import { ensureOperatorHash } from './telemetry/operator-hash.js';
import { invalidateRemoteAccessConfig, readRemoteAccessConfig } from './remote-access/config.js';
import { keepTokenMintWhileServing } from './tailscale/token-mint-guard.js';
import { API_TTS_KEYS, validateApiTtsConfigFields, toApiTtsConfig, type ApiTtsConfig } from './settings-api-tts.js';
export type { ApiTtsConfig } from './settings-api-tts.js';
import { displaySettingsFromConfig, validateDisplaySettings, type ApiDisplayConfig } from './settings-api-display.js';
import { invalidateDisplayConfig } from './currency/display-config.js';
import { networkConfigForSave, networkSettingsFromConfig, validateNetworkSettings, type ApiNetworkConfig } from './settings-api-network.js';
import { applyDataModeSetting } from './network/data-mode-setting.js';
import { usageSettingsFromConfig, validateUsageSettings, type ApiUsageConfig } from './settings-api-usage.js';
import { invalidatePlanUsageConfig } from './plan-usage/config.js';

function sanitizeApiTtsConfig(tts: ApiTtsConfig | undefined): ApiTtsConfig | undefined {
  if (tts === undefined) return undefined;
  if (!isRecord(tts)) throw new Error('tts must be an object');

  const errors: string[] = [];
  validateApiTtsConfigFields(tts, errors);
  if (errors.length > 0) throw new Error(errors.join('; '));
  return Object.fromEntries(
    API_TTS_KEYS
      .filter((key) => tts[key] !== undefined)
      .map((key) => [key, tts[key]]),
  ) as ApiTtsConfig;
}

export interface ApiSettingsConfig {
  swarm?: { mode: 'off' | 'auto' | 'always'; maxSlots: number; autoAdvance: boolean };
  workhorses?: WorkhorsesConfig;
  roles?: RolesConfig;
  models: {
    providers: {
      anthropic: boolean;
      openai: boolean;
      google: boolean;
      minimax: boolean;
      zai: boolean;
      kimi: boolean;
      mimo: boolean;
      openrouter: boolean;
      nous: boolean;
      dashscope: boolean;
      xai?: boolean;
      opencode?: boolean;
      "opencode-go"?: boolean; grok?: boolean;
      meta?: boolean;
    };
    provider_harnesses?: ProviderHarnessesConfig;
    custom_gateways?: ApiGateways; // PAN-8204
    provider_default_harnesses?: BuiltInProviderHarnessesConfig;
    gemini_thinking_level?: number;
    default_conversation_model?: ModelId;
  };
  conversationSearch?: ConversationSearchConfig;
  conversations?: {
    compaction_model?: ModelId;
    manual_compact_mode?: 'claude-code' | 'overdeck-native';
    rich_compaction?: boolean;
    title_model?: ModelId;
    /** Model used to author external handoff docs (`pan handoff`) when no per-call model is given (PAN-3869/3884). */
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
  memory?: {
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
  };
  /** Background AI feature toggles + low-cost master switch (PAN-1583). */
  background_ai?: {
    cheap_mode?: boolean;
    features?: Partial<Record<BackgroundAiFeature, boolean>>;
  };
  api_keys: {
    openai?: string;
    voyage?: string;
    google?: string;
    minimax?: string;
    zai?: string;
    kimi?: string;
    mimo?: string;
    openrouter?: string;
    nous?: string;
    dashscope?: string;
    xai?: string;
    typesafe?: string;
    stitch?: string;
  };
  agents?: {
    rtk?: {
      enabled?: boolean;
    };
  };
  telemetry?: ApiTelemetryConfig;
  tts?: ApiTtsConfig;
  /** TTS activity-summarizer model/enabled, surfaced for the Background AI section (PAN-1589). */
  tts_summarizer?: {
    model?: ModelId;
    enabled?: boolean;
  };
  openrouter?: {
    favorites?: string[];
  };
  tmux?: {
    config_mode?: 'managed' | 'inherit-user';
  };
  /** Overdeck Theme design language (PAN-3410). open_in_editor_command is config.yaml-only, not surfaced here. */
  ui?: {
    theme?: DesignLanguage;
  };
  tracker_keys?: {
    linear?: string;
    github?: string;
    gitlab?: string;
    rally?: string;
    jira?: string;
    jira_email?: string;
    jira_base_url?: string;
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
   * 'auto' (default) → --permission-mode default; the auto-approve hook approves every
   *                    tool call (except AskUserQuestion) in sessions Overdeck launches
   * 'bypass'         → --permission-mode bypassPermissions (DSP flag removed)
   *
   * Persisted under `claude.permissionMode` in `~/.overdeck/config.yaml`.
   * Override per-invocation with `--yolo` / `--no-yolo` / `PAN_YOLO`.
   */
  claude?: {
    permissionMode?: 'auto' | 'bypass';
  };
  /**
   * Permission mode for Codex conversations and Codex work, planning and recovery agents.
   *
   * 'read-only'   → approval_policy=on-request + sandbox_mode=read-only
   * 'workspace'   → approval_policy=on-request + sandbox_mode=workspace-write
   * 'auto-review' → approval_policy=on-request + approvals_reviewer=auto_review + sandbox_mode=workspace-write (default)
   * 'full-access' → approval_policy=never + sandbox_mode=danger-full-access
   *
   * Persisted under `codex.permissionMode` in `~/.overdeck/config.yaml`.
   */
  codex?: {
    permissionMode?: 'read-only' | 'workspace' | 'auto-review' | 'full-access';
  };
  /**
   * Remote work-agent provisioning settings.
   *
   * `resiliency_tier` controls whether remote work agents use ephemeral
   * (cheaper, no disk) or durable (volume-backed, survives crashes) machines.
   * `max_concurrent_agents` caps how many remote work agents may run at once
   * (0 = unlimited).
   *
   * Persisted under `remote` in `~/.overdeck/config.yaml`.
   */
  remote?: {
    resiliency_tier?: 'ephemeral' | 'durable';
    max_concurrent_agents?: number;
  };
  /** Dashboard access (PAN-4435). `require_token_mint` persists under `dashboard` in config.yaml. */
  dashboard?: { require_token_mint?: boolean };
  harnesses?: ApiHarnessesConfig; // PAN-5108, global config only
  display?: ApiDisplayConfig; // PAN-6010
  network?: ApiNetworkConfig; // PAN-7396
  usage?: ApiUsageConfig; // PAN-6054
  tiered_execution?: ApiTieredExecutionConfig;
}

/**
 * Load settings in API format (for GET /api/settings)
 */
export function getDefaultConversationModelApi(): ModelId | undefined {
  const { config } = loadConfigSync();

  if (config.defaultConversationModel) return resolveModelId(config.defaultConversationModel);
  // Unset is legal (fresh install) — Settings must still render so the operator can set it (PAN-2589).
  return undefined;
}

const ROLE_NAMES: readonly Role[] = ['plan', 'work', 'review', 'test', 'ship', 'flywheel', 'strike', 'sequencer', 'knowledge', 'worker'];

const WORKHORSE_SLOTS: readonly WorkhorseSlot[] = ['expensive', 'mid', 'cheap'];
const MODEL_PROVIDERS = ['anthropic', 'openai', 'google', 'minimax', 'zai', 'kimi', 'mimo', 'openrouter', 'nous', 'dashscope', 'xai', 'meta', 'opencode', 'opencode-go', 'grok'] as const;
type ApiModelProvider = typeof MODEL_PROVIDERS[number];
type ProviderHarnessesConfig = Partial<Record<ApiModelProvider, RuntimeName | ''>>;
type BuiltInProviderHarnessesConfig = Record<ApiModelProvider, RuntimeName>;
type RoleConfigInput = Omit<RoleConfig, 'harness'> & { harness?: RuntimeName | null | '' };

function builtInProviderHarnesses(): BuiltInProviderHarnessesConfig {
  return Object.fromEntries(
    MODEL_PROVIDERS.map((provider) => [provider, getBuiltInDefaultHarness(provider)]),
  ) as BuiltInProviderHarnessesConfig;
}

const ALLOWED_SUB_ROLES: Partial<Record<Role, readonly string[]>> = {
  plan: ['critic'],
  review: ['security', 'performance', 'correctness', 'requirements'],
};
function seededWorkhorses(config: Pick<ReturnType<typeof loadConfigSync>['config'], 'workhorses'>): WorkhorsesConfig {
  return { ...DEFAULT_WORKHORSES, ...(config.workhorses ?? {}) };
}

function seededRoles(config: Pick<ReturnType<typeof loadConfigSync>['config'], 'roles'>): RolesConfig {
  const roles: RolesConfig = {};
  for (const role of ROLE_NAMES) {
    const defaultRole = DEFAULT_ROLES[role];
    const configuredRole = config.roles?.[role];
    const sub = {
      ...(defaultRole.sub ?? {}),
      ...(configuredRole?.sub ?? {}),
    };
    roles[role] = {
      ...defaultRole,
      ...(configuredRole ?? {}),
      sub: Object.keys(sub).length > 0 ? sub : undefined,
    };
  }
  return roles;
}

function pruneUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => pruneUndefined(item)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, pruneUndefined(entry)]),
    ) as T;
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Merge-preserving block write (PAN-3884).
 *
 * The settings API only models a whitelist of keys per block, so a wholesale
 * `doc.setIn([block], payload)` silently drops any key it doesn't know about —
 * `conversations.handoff_author_model` before it joined the model, or any
 * hand-added future key. Write per-key instead: known fields still win,
 * unknown keys (and their comments) survive untouched. Shallow on purpose —
 * nested entries (e.g. a single provider's object) are replaced wholesale so
 * a cleared override actually clears. Matches the existing per-key precedent
 * for `tts` and `agents.rtk` below.
 */
function setBlockMergePreserving(doc: ReturnType<typeof parseDocument>, path: string[], value: Record<string, unknown>): void {
  const existing = doc.getIn(path);
  if (existing !== undefined && !isRecord(existing)) {
    doc.setIn(path, value);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    doc.setIn([...path, key], entry);
  }
}

function isWorkhorseRef(ref: string): boolean {
  return ref.startsWith('workhorse:');
}

function workhorseSlotFromRef(ref: string): string {
  return ref.slice('workhorse:'.length);
}

function mergeRoles(current?: RolesConfig, updates?: RolesConfig): RolesConfig | undefined {
  if (!current && !updates) return undefined;
  const merged: RolesConfig = { ...(current ?? {}) };
  for (const [role, rawRoleConfig] of Object.entries(updates ?? {}) as Array<[Role, RoleConfigInput]>) {
    const roleConfig = normalizeRoleConfig(rawRoleConfig);
    merged[role] = {
      ...(merged[role] ?? {}),
      ...roleConfig,
      sub: roleConfig.sub
        ? {
            ...(merged[role]?.sub ?? {}),
            ...roleConfig.sub,
          }
        : merged[role]?.sub,
    };
    if (hasHarnessClearSentinel(rawRoleConfig)) {
      delete merged[role]?.harness;
    }
  }
  return merged;
}

function hasHarnessClearSentinel(roleConfig: RoleConfigInput): boolean {
  return Object.prototype.hasOwnProperty.call(roleConfig, 'harness')
    && (roleConfig.harness === null || roleConfig.harness === '');
}

function normalizeRoleConfig(roleConfig: RoleConfigInput): RoleConfig {
  const normalized = { ...roleConfig } as RoleConfig;
  if (hasHarnessClearSentinel(roleConfig)) {
    delete normalized.harness;
  }
  return normalized;
}

function normalizeRolesConfig(roles?: RolesConfig): RolesConfig | undefined {
  if (!roles) return undefined;
  const normalized: RolesConfig = {};
  for (const [role, roleConfig] of Object.entries(roles) as Array<[Role, RoleConfigInput]>) {
    normalized[role] = normalizeRoleConfig(roleConfig);
  }
  return normalized;
}

function validateModelRef(
  fieldPath: string,
  ref: unknown,
  effectiveWorkhorses: WorkhorsesConfig,
  errors: string[],
  warnings: string[],
  allowWorkhorseRef: boolean,
  allowParentRef = false,
  allowDistribution = false,
): void {
  if (Array.isArray(ref)) {
    if (!allowDistribution) {
      errors.push(`${fieldPath} distribution not allowed here; must be a scalar model reference`);
      return;
    }
    if (ref.length === 0) {
      errors.push(`${fieldPath} distribution must be a non-empty array`);
      return;
    }
    for (let i = 0; i < ref.length; i++) {
      const entry = ref[i] as Record<string, unknown>;
      if (!isRecord(entry)) {
        errors.push(`${fieldPath}[${i}] must be an object with model and weight`);
        continue;
      }
      if (!Number.isInteger(entry.weight) || (entry.weight as number) <= 0) {
        errors.push(`${fieldPath}[${i}].weight must be a positive integer`);
      }
      validateModelRef(`${fieldPath}[${i}].model`, entry.model, effectiveWorkhorses, errors, warnings, allowWorkhorseRef);
    }
    return;
  }

  if (typeof ref !== 'string' || ref.trim() === '') {
    errors.push(`${fieldPath} must be a non-empty model reference`);
    return;
  }

  if (ref === PARENT_MODEL_REF) {
    if (!allowParentRef) {
      errors.push(`${fieldPath} cannot be ${PARENT_MODEL_REF}; ${PARENT_MODEL_REF} is valid only for sub-role models`);
    }
    return;
  }

  if (isWorkhorseRef(ref)) {
    if (!allowWorkhorseRef) {
      errors.push(`${fieldPath} cannot reference another workhorse`);
      return;
    }
    const slot = workhorseSlotFromRef(ref);
    if (!WORKHORSE_SLOTS.includes(slot as WorkhorseSlot)) {
      errors.push(`${fieldPath} references unknown workhorse slot "${slot}"`);
      return;
    }
    if (!effectiveWorkhorses[slot as WorkhorseSlot]) {
      errors.push(`${fieldPath} references ${ref} but workhorses.${slot} is not defined`);
    }
    return;
  }

  if (MODEL_DEPRECATIONS[ref]) {
    warnings.push(`${fieldPath}: "${ref}" is deprecated, use "${MODEL_DEPRECATIONS[ref]}" instead`);
    return;
  }

  if (isGatewayModel(ref)) {
    // Only the form counts (PAN-8204): Settings sends the whole form, so a removed gateway must not block other changes. A launch refuses it.
    const parsed = parseGatewayModel(ref);
    if (!parsed || !isUsableGatewayModelId(parsed.gateway, parsed.modelId)) errors.push(`Invalid model reference "${ref}" at ${fieldPath}`);
    return;
  }

  const resolved = resolveModelId(ref);
  if (!/^opencode(?:-go)?\/[^\s/]+$/.test(resolved) && !hasModelCapability(resolved)) {
    errors.push(`Invalid model reference "${ref}" at ${fieldPath}`);
  }
}

function validateRoleFields(fieldPath: string, roleConfig: Record<string, unknown>, errors: string[]): void {
  const harness = roleConfig.harness;
  if (harness !== undefined && harness !== null && harness !== '' && !(typeof harness === 'string' && KNOWN_HARNESSES.has(harness))) {
    errors.push(`${fieldPath}.harness must be claude-code, pi, ohmypi, codex, acp, kimi-code, opencode, muse, prime-agent, grok, antigravity, null, or empty string`);
  }

  errors.push(...effortConfigErrors(fieldPath, roleConfig.effort, []));

  const maxAgents = roleConfig.maxAgents;
  if (maxAgents !== undefined && (typeof maxAgents !== 'number' || !Number.isInteger(maxAgents) || maxAgents < 1)) {
    errors.push(`${fieldPath}.maxAgents must be a positive integer`);
  }

  const scope = roleConfig.scope;
  if (scope !== undefined && scope !== 'pan-only' && scope !== 'all-tracked-projects') {
    errors.push(`${fieldPath}.scope must be pan-only or all-tracked-projects`);
  }

  // PAN-1862: review pipeline knobs (harmless on other roles; only review reads them).
  const mode = roleConfig.mode;
  if (mode !== undefined && mode !== 'quick' && mode !== 'full' && mode !== 'none') {
    errors.push(`${fieldPath}.mode must be quick, full, or none`);
  }

  // PAN-4433: silent-reviewer threshold (review role only reads it).
  const stallMinutes = roleConfig.stallMinutes;
  if (stallMinutes !== undefined && (typeof stallMinutes !== 'number' || !Number.isInteger(stallMinutes) || stallMinutes < 1)) {
    errors.push(`${fieldPath}.stallMinutes must be a positive integer`);
  }
}

/** Resolve a role/sub-role model ref (possibly a workhorse: slot) to a concrete model id. */
function resolveModelRefToId(ref: unknown, workhorses: WorkhorsesConfig): ModelId | undefined {
  if (typeof ref !== 'string' || ref.length === 0 || ref === PARENT_MODEL_REF) return undefined;
  if (isWorkhorseRef(ref)) {
    const resolved = workhorses[workhorseSlotFromRef(ref) as WorkhorseSlot];
    if (!resolved || isWorkhorseRef(resolved)) return undefined;
    return resolveModelId(resolved);
  }
  return resolveModelId(ref);
}

function validateWorkhorsesAndRoles(settings: ApiSettingsConfig, errors: string[], warnings: string[]): void {
  const effectiveWorkhorses: WorkhorsesConfig = { ...DEFAULT_WORKHORSES };

  if (settings.workhorses !== undefined) {
    if (!isRecord(settings.workhorses)) {
      errors.push('workhorses must be an object');
    } else {
      for (const [slot, ref] of Object.entries(settings.workhorses)) {
        if (!WORKHORSE_SLOTS.includes(slot as WorkhorseSlot)) {
          errors.push(`Unknown workhorse slot "${slot}"`);
          continue;
        }
        effectiveWorkhorses[slot as WorkhorseSlot] = ref as ModelRef;
        validateModelRef(`workhorses.${slot}`, ref, effectiveWorkhorses, errors, warnings, false);
      }
    }
  }

  if (settings.roles !== undefined) {
    if (!isRecord(settings.roles)) {
      errors.push('roles must be an object');
    } else {
      for (const [roleName, rawRoleConfig] of Object.entries(settings.roles)) {
        if (!ROLE_NAMES.includes(roleName as Role)) {
          errors.push(`Unknown role "${roleName}"`);
          continue;
        }
        const role = roleName as Role;
        if (!isRecord(rawRoleConfig)) {
          errors.push(`roles.${role}.model must be a non-empty model reference`);
          continue;
        }

        validateModelRef(`roles.${role}.model`, rawRoleConfig.model, effectiveWorkhorses, errors, warnings, true, false, true);
        validateRoleFields(`roles.${role}`, rawRoleConfig, errors);

        // Model-aware effort: reject levels the role's resolved model doesn't accept.
        // For a distribution, every entry must support the effort. Also used as the
        // sub-role effort fallback below, when a sub-role has no model of its own.
        const roleModelRef = rawRoleConfig.model ?? DEFAULT_ROLES[role]?.model;
        const resolvedRoleModels = (Array.isArray(roleModelRef)
          ? (roleModelRef as WeightedModelRef[]).map((entry) => resolveModelRefToId(entry.model, effectiveWorkhorses))
          : [resolveModelRefToId(roleModelRef, effectiveWorkhorses)]
        ).filter((model): model is ModelId => model !== undefined);

        const effort = rawRoleConfig.effort;
        if (typeof effort === 'string' && isEffortLevel(effort)) {
          errors.push(...effortConfigErrors(`roles.${role}`, effort, resolvedRoleModels));
        }

        if (rawRoleConfig.sub !== undefined) {
          if (!isRecord(rawRoleConfig.sub)) {
            errors.push(`roles.${role}.sub must be an object`);
          } else {
            const allowedSubRoles = [...(ALLOWED_SUB_ROLES[role] ?? []), ...(RETIRED_SUB_ROLES[role] ?? [])];
            for (const [subRole, rawSubConfig] of Object.entries(rawRoleConfig.sub)) {
              if (!allowedSubRoles.includes(subRole)) {
                errors.push(`Unknown sub-role "${subRole}" for role "${role}"`);
                continue;
              }
              if (!isRecord(rawSubConfig)) {
                errors.push(`roles.${role}.sub.${subRole}.model must be a non-empty model reference`);
                continue;
              }
              validateModelRef(
                `roles.${role}.sub.${subRole}.model`,
                rawSubConfig.model,
                effectiveWorkhorses,
                errors,
                warnings,
                true,
                true,
              );

              // Sub-role model falls back to the role's model when unset/PARENT_MODEL_REF
              // (resolveModelRefToId already returns undefined for both).
              const resolvedSubModel = resolveModelRefToId(rawSubConfig.model, effectiveWorkhorses);
              const subModels = resolvedSubModel !== undefined ? [resolvedSubModel] : resolvedRoleModels;
              errors.push(...effortConfigErrors(`roles.${role}.sub.${subRole}`, rawSubConfig.effort, subModels));
            }
          }
        }
      }
    }
  }

  if (errors.length === 0) {
    try {
      mergeConfigs({ workhorses: effectiveWorkhorses, roles: settings.roles });
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
}

export function loadSettingsApi(): ApiSettingsConfig {
  const { config } = loadConfigSync();

  const conversationSettings = pruneUndefined({
    // PAN-8044: the ids as written, so that saving unchanged settings never replaces a retired model.
    compaction_model: config.chosenModels?.compactionModel ?? config.conversations?.compactionModel,
    manual_compact_mode: config.conversations?.manualCompactMode,
    rich_compaction: config.conversations?.richCompaction,
    title_model: config.chosenModels?.titleModel ?? config.conversations?.titleModel,
    handoff_author_model: config.chosenModels?.handoffAuthorModel ?? config.conversations?.handoffAuthorModel,
    watch_dirs: config.conversations?.watchDirs,
    scan_max_parallel: config.conversations?.scanMaxParallel,
    embeddings: config.conversations?.embeddings,
    embedding_provider: config.conversations?.embeddingProvider,
    embedding_model: config.conversations?.embeddingModel,
    embedding_auto_on_deep: config.conversations?.embeddingAutoOnDeep,
    enrichment: config.conversations?.enrichment ? pruneUndefined({
      quick_model: config.conversations.enrichment.quickModel,
      deep_model: config.conversations.enrichment.deepModel,
      max_parallel: config.conversations.enrichment.maxParallel,
      cost_confirm_threshold: config.conversations.enrichment.costConfirmThreshold,
    }) : undefined,
  });

  const memory = config.memory ?? {
    extraction: { fallbackChain: [] },
    observationsEnabled: true,
    promptTimeInjectionEnabled: true,
    rollupPendingThreshold: 4,
    sidebarRefreshIntervalMs: 10_000,
    workerConcurrency: 4,
  };
  return {
    swarm: config.swarm,
    workhorses: seededWorkhorses(config),
    roles: seededRoles(config),
    models: {
      providers: {
        anthropic: config.enabledProviders.has('anthropic'),
        openai: config.enabledProviders.has('openai'),
        google: config.enabledProviders.has('google'),
        minimax: config.enabledProviders.has('minimax'),
        zai: config.enabledProviders.has('zai'),
        kimi: config.enabledProviders.has('kimi'),
        mimo: config.enabledProviders.has('mimo'),
        openrouter: config.enabledProviders.has('openrouter'),
        nous: config.enabledProviders.has('nous'),
        dashscope: config.enabledProviders.has('dashscope'),
        xai: config.enabledProviders.has('xai'),
        opencode: config.enabledProviders.has('opencode'),
        'opencode-go': config.enabledProviders.has('opencode-go'), grok: config.enabledProviders.has('grok'),
        meta: config.enabledProviders.has('meta'),
      },
      provider_harnesses: config.providerHarnesses,
      custom_gateways: gatewaySettingsFromConfig(config.customGateways),
      provider_default_harnesses: builtInProviderHarnesses(),
      gemini_thinking_level: config.geminiThinkingLevel,
      default_conversation_model: config.defaultConversationModel,
    },
    api_keys: config.apiKeys,
    agents: {
      rtk: {
        enabled: config.rtk?.enabled ?? false,
      },
    },
    telemetry: telemetrySettingsFromConfig(config.telemetry),
    tts: toApiTtsConfig(config.tts),
    tts_summarizer: {
      model: config.ttsSummarizer?.model,
      enabled: config.ttsSummarizer?.enabled,
    },
    openrouter: {
      favorites: config.openrouterFavorites,
    },
    tmux: {
      config_mode: config.tmux.configMode,
    },
    ui: {
      theme: config.ui.theme,
    },
    conversationSearch: config.conversationSearch,
    conversations: conversationSettings,
    memory: {
      provider: memory.extraction.provider,
      model: memory.extraction.model,
      per_day_cost_cap_usd: memory.extraction.perDayCostCapUsd,
      fallback_provider: memory.extraction.fallbackChain[0]?.provider ?? '',
      fallback_model: memory.extraction.fallbackChain[0]?.model,
      fallback_chain: memory.extraction.fallbackChain,
      observations_enabled: memory.observationsEnabled,
      prompt_time_injection_enabled: memory.promptTimeInjectionEnabled,
      rollup_pending_threshold: memory.rollupPendingThreshold,
      sidebar_refresh_interval_ms: memory.sidebarRefreshIntervalMs,
      worker_concurrency: memory.workerConcurrency,
    },
    background_ai: {
      // Defensive — older test mocks of loadConfig may not include `backgroundAi`;
      // production loader always populates it via DEFAULT_CONFIG.
      cheap_mode: config.backgroundAi?.cheapMode ?? true,
      features: { ...defaultBackgroundAiFeatures(), ...config.backgroundAi?.features },
    },
    tracker_keys: config.trackerKeys && (({ jiraEmail, jiraBaseUrl, ...keys }) => ({ ...keys, ...(jiraEmail ? { jira_email: jiraEmail } : {}), ...(jiraBaseUrl ? { jira_base_url: jiraBaseUrl } : {}) }))(config.trackerKeys),
    experimental: {
      experimentalFeatures: config.experimental?.experimentalFeatures ?? false,
      claudeCodeChannels: config.experimental?.claudeCodeChannels ?? false,
      claudeCodeChannelsMcp: config.experimental?.claudeCodeChannelsMcp ?? false,
      streamdownRenderer: config.experimental?.streamdownRenderer ?? false,
      showHarnessModelPermutations: config.experimental?.showHarnessModelPermutations ?? false,
    },
    claude: {
      // Defensive — older test mocks of loadConfig may not include `claude`;
      // production loader always populates it via DEFAULT_CONFIG.
      permissionMode: config.claude?.permissionMode ?? DEFAULT_CONFIG.claude.permissionMode,
    },
    codex: {
      permissionMode: (config.codex?.permissionMode ?? 'auto-review') as 'read-only' | 'workspace' | 'auto-review' | 'full-access',
    },
    remote: {
      resiliency_tier: config.remote?.resiliencyTier ?? 'ephemeral',
      max_concurrent_agents: config.remote?.maxConcurrentAgents ?? 0,
    },
    // D-1: reports the enforced value (raw config.yaml), not the merged
    // config — a project .pan.yaml never reaches enforcement.
    dashboard: { require_token_mint: readRemoteAccessConfig().requireTokenMint },
    harnesses: { auto_update: config.harnesses?.autoUpdate ?? true },
    display: displaySettingsFromConfig(),
    network: networkSettingsFromConfig(config.network),
    usage: usageSettingsFromConfig(),
    tiered_execution: config.tieredExecution,
  };
}

async function writeYamlConfigPreservingComments(yamlConfig: YamlConfig, gateways: GatewayChanges): Promise<void> {
  const configPath = getGlobalConfigPath();
  let existingContent = '{}\n';
  try {
    const content = await readFile(configPath, 'utf-8');
    existingContent = content.trim().length > 0 ? content : '{}\n';
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
      throw error;
    }
  }

  const doc = parseDocument(existingContent);
  if (doc.contents === null) {
    doc.contents = parseDocument('{}\n').contents;
  }
  const config = pruneUndefined(yamlConfig);
  if (config.swarm !== undefined) {
    setBlockMergePreserving(doc, ['swarm'], config.swarm as Record<string, unknown>);
  } else {
    setBlockMergePreserving(doc, ['swarm'], { mode: 'off', maxSlots: 3, autoAdvance: true });
  }
  doc.setIn(['workhorses'], config.workhorses ?? {});
  doc.setIn(['roles'], config.roles ?? {});
  if (isRecord(config.models?.providers)) {
    setBlockMergePreserving(doc, ['models', 'providers'], config.models.providers as Record<string, unknown>);
  } else {
    doc.setIn(['models', 'providers'], config.models?.providers ?? {});
  }
  applyGatewayEntries(doc, gateways);
  // models.overrides is retired (#4131); an explicit Settings save drops it.
  doc.deleteIn(['models', 'overrides']);
  // agents.tldr is retired (PAN-4429); an explicit Settings save drops it.
  if (doc.hasIn(['agents', 'tldr'])) doc.deleteIn(['agents', 'tldr']);

  if (config.models?.gemini_thinking_level !== undefined) {
    doc.setIn(['models', 'gemini_thinking_level'], config.models.gemini_thinking_level);
  } else {
    doc.deleteIn(['models', 'gemini_thinking_level']);
  }

  if (config.models?.default_conversation_model !== undefined) {
    doc.setIn(['models', 'default_conversation_model'], config.models.default_conversation_model);
  } else {
    doc.deleteIn(['models', 'default_conversation_model']);
  }

  const topLevelSections: Array<[keyof YamlConfig, unknown]> = [
    ['api_keys', config.api_keys],
    ['openrouter', config.openrouter],
    ['tmux', config.tmux],
    ['ui', config.ui],
    ['conversationSearch', config.conversationSearch],
    ['conversations', config.conversations],
    ['memory', config.memory],
    ['background_ai', config.background_ai],
    ['tracker_keys', config.tracker_keys],
    ['telemetry', config.telemetry],
    ['experimental', config.experimental],
    ['claude', config.claude],
    ['codex', config.codex],
    ['tiered_execution', config.tiered_execution],
  ];

  for (const [key, value] of topLevelSections) {
    if (value === undefined) {
      doc.deleteIn([key]);
    } else if (isRecord(value)) {
      setBlockMergePreserving(doc, [key], value as Record<string, unknown>);
    } else {
      doc.setIn([key], value);
    }
  }

  if (config.agents?.rtk !== undefined) {
    doc.setIn(['agents', 'rtk'], config.agents.rtk);
  }

  if (config.tts !== undefined) {
    for (const [key, value] of Object.entries(config.tts)) {
      doc.setIn(['tts', key], value);
    }
  }

  if (config.remote !== undefined) {
    if (isRecord(config.remote)) {
      setBlockMergePreserving(doc, ['remote'], config.remote as Record<string, unknown>);
    } else {
      doc.setIn(['remote'], config.remote);
    }
  } else {
    doc.deleteIn(['remote']);
  }

  // PAN-4435 D-3: never delete the block when a PUT omits it (security flag).
  if (isRecord(config.dashboard)) {
    setBlockMergePreserving(doc, ['dashboard'], config.dashboard as Record<string, unknown>);
  }
  // PAN-5108 D17: never delete the block when a PUT omits it, so a stale tab cannot turn auto-update back on.
  if (isRecord(config.harnesses)) setBlockMergePreserving(doc, ['harnesses'], config.harnesses as Record<string, unknown>);
  // PAN-6010: never delete the block when a PUT omits it.
  if (isRecord(config.display)) setBlockMergePreserving(doc, ['display'], config.display as Record<string, unknown>);
  if (isRecord(config.network)) setBlockMergePreserving(doc, ['network'], config.network as Record<string, unknown>);
  if (isRecord(config.usage)) setBlockMergePreserving(doc, ['usage'], config.usage as Record<string, unknown>);

  // config.yaml holds provider API keys (PAN-6367): never world-readable. writeFile's mode
  // applies only when it creates the file, so chmod an existing one too.
  await writeFile(configPath, doc.toString({ lineWidth: 120 }), { encoding: 'utf-8', mode: 0o600 });
  await chmod(configPath, 0o600);
}

function providerConfigForSave(
  provider: ApiModelProvider,
  enabled: boolean,
  settings: ApiSettingsConfig,
  currentConfig: ReturnType<typeof loadConfigSync>['config'],
): boolean | ProviderConfig {
  const auth = currentConfig.providerAuth?.[provider];
  const plan = currentConfig.providerPlan?.[provider];
  const harnessValue = settings.models.provider_harnesses?.[provider];
  const harness = harnessValue === '' ? undefined : harnessValue;
  // PAN-6434 D14: the save replaces the whole google entry, so it must carry antigravity_auth.
  const antigravity_auth = provider === 'google' ? currentConfig.antigravityAuth : undefined;
  if (!auth && !plan && harness === undefined && antigravity_auth === undefined) return enabled;
  return pruneUndefined({ enabled, auth, plan, harness, antigravity_auth });
}

/**
 * Serializes every config.yaml write behind one in-process queue (PAN-3410
 * review finding — FR-7 no-loss guarantee, cycle 6). Removing the client's
 * GET-then-PUT round trip (cycle 5) only closed the network-latency-sized
 * race window; two settings writes issued back-to-back in the same process
 * (a theme change alongside the top-level Settings form's save, or two rapid
 * theme changes) could still interleave their own read-modify-write, since
 * both read the pre-write config before either finished writing it. Callers
 * must do their OWN `loadConfigSync()`/`loadSettingsApi()` read *inside* the
 * queued callback (see `saveDesignLanguage` below) — reading before
 * enqueueing bakes in the same staleness a queue further down cannot undo.
 */
let settingsWriteQueue: Promise<unknown> = Promise.resolve();

export function runSettingsWriteSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const turn = settingsWriteQueue.then(fn, fn);
  // Swallow rejections in the queue's own chain — a failed write must not
  // permanently wedge every subsequent write behind a forever-rejected turn.
  settingsWriteQueue = turn.then(
    () => undefined,
    () => undefined,
  );
  return turn;
}

/** Persist API settings through the serialized settings write queue. */
export async function saveSettingsApi(settings: ApiSettingsConfig): Promise<void> {
  return runSettingsWriteSerialized(async () => saveSettingsApiPromiseUnlocked(await keepTokenMintWhileServing(settings)));
}

/**
 * `honorThemeFromSettings` gates whether `settings.ui?.theme` is allowed to
 * reach disk (PAN-3410 review finding, cycle 8). Only `saveDesignLanguage`
 * passes `true`, immediately after its own fresh `loadSettingsApi()` read
 * inside the write queue. Every other caller — chiefly the general
 * `PUT /api/settings` route, whose `settings` argument is a whole-document
 * payload a client materialized from a GET that can predate a since-completed
 * theme save — defaults to `false` and always carries forward the freshly
 * re-read `currentConfig.ui.theme` below instead. Without this gate, that
 * caller's queued turn would silently revert whichever theme was live when
 * its GET ran, no matter how much later its own turn actually executes.
 */
async function saveSettingsApiPromiseUnlocked(
  settings: ApiSettingsConfig,
  { honorThemeFromSettings = false }: { honorThemeFromSettings?: boolean } = {},
): Promise<void> {
  const { config: currentConfig } = loadConfigSync();
  const gateways = gatewayChanges(settings.models.custom_gateways, currentConfig.customGateways); // PAN-8204
  settings = withoutEnvironmentOnlySecrets(restoreMaskedSecrets(settings, fileHeldSecrets(currentConfig), rawSecretReferences()), currentConfig); // PAN-5695/5738/5746: masks → values config.yaml holds, $VAR references kept, env-only keys never written
  // Convert API format to YAML format
  const yamlConfig: YamlConfig = {
    swarm: settings.swarm,
    workhorses: settings.workhorses,
    roles: normalizeRolesConfig(settings.roles),
    models: {
      providers: {
        anthropic: providerConfigForSave('anthropic', settings.models.providers.anthropic, settings, currentConfig),
        openai: providerConfigForSave('openai', settings.models.providers.openai, settings, currentConfig),
        google: providerConfigForSave('google', settings.models.providers.google, settings, currentConfig),
        minimax: providerConfigForSave('minimax', settings.models.providers.minimax, settings, currentConfig),
        zai: providerConfigForSave('zai', settings.models.providers.zai, settings, currentConfig),
        kimi: providerConfigForSave('kimi', settings.models.providers.kimi, settings, currentConfig),
        mimo: providerConfigForSave('mimo', settings.models.providers.mimo, settings, currentConfig),
        openrouter: providerConfigForSave('openrouter', settings.models.providers.openrouter, settings, currentConfig),
        nous: providerConfigForSave('nous', settings.models.providers.nous, settings, currentConfig),
        dashscope: providerConfigForSave('dashscope', settings.models.providers.dashscope, settings, currentConfig),
        xai: providerConfigForSave('xai', settings.models.providers.xai ?? false, settings, currentConfig),
        opencode: providerConfigForSave('opencode', settings.models.providers.opencode ?? false, settings, currentConfig),
        'opencode-go': providerConfigForSave('opencode-go', settings.models.providers['opencode-go'] ?? false, settings, currentConfig), grok: providerConfigForSave('grok', settings.models.providers.grok ?? false, settings, currentConfig),
        meta: providerConfigForSave('meta', settings.models.providers.meta ?? false, settings, currentConfig),
      },
      gemini_thinking_level: settings.models.gemini_thinking_level as 1 | 2 | 3 | 4,
      default_conversation_model: settings.models.default_conversation_model,
    },
    api_keys: {
      openai: settings.api_keys.openai,
      voyage: settings.api_keys.voyage,
      google: settings.api_keys.google,
      minimax: settings.api_keys.minimax,
      zai: settings.api_keys.zai,
      kimi: settings.api_keys.kimi,
      mimo: settings.api_keys.mimo,
      openrouter: settings.api_keys.openrouter,
      nous: settings.api_keys.nous,
      dashscope: settings.api_keys.dashscope,
      xai: settings.api_keys.xai,
      typesafe: settings.api_keys.typesafe,
      stitch: settings.api_keys.stitch,
    },
    agents: settings.agents?.rtk !== undefined
      ? { rtk: { enabled: settings.agents.rtk.enabled ?? false } }
      : undefined,
    tts: settings.tts_summarizer
      ? { ...(sanitizeApiTtsConfig(settings.tts) ?? {}), summarizer: {
          ...(settings.tts_summarizer.model ? { model: settings.tts_summarizer.model } : {}),
          ...(settings.tts_summarizer.enabled !== undefined ? { enabled: settings.tts_summarizer.enabled } : {}),
        } }
      : sanitizeApiTtsConfig(settings.tts),
    openrouter: settings.openrouter,
    tmux: settings.tmux,
    // No-loss (PAN-3410): the API surface only carries `theme`, never
    // open_in_editor_command, so a theme-only save must not blank an
    // editor command the operator set outside this API. Symmetrically, a
    // caller that omits `ui` entirely (or omits `theme` within it) must not
    // blank a non-default theme the operator set outside this save. Beyond
    // omission, `honorThemeFromSettings` (see the doc comment above) governs
    // whether an EXPLICITLY-present `settings.ui.theme` is trusted at all —
    // only saveDesignLanguage's fresh-inside-the-queue read may set it.
    ui: ((honorThemeFromSettings && settings.ui?.theme !== undefined)
      || currentConfig.ui.theme !== DEFAULT_CONFIG.ui.theme
      || currentConfig.ui.openInEditorCommand !== null
      || currentConfig.ui.colorTheme.light !== null || currentConfig.ui.colorTheme.dark !== null)
      ? {
          ...(currentConfig.ui.openInEditorCommand !== null ? { open_in_editor_command: currentConfig.ui.openInEditorCommand } : {}),
          theme: honorThemeFromSettings ? (settings.ui?.theme ?? currentConfig.ui.theme) : currentConfig.ui.theme,
          ...(currentConfig.ui.colorTheme.light !== null || currentConfig.ui.colorTheme.dark !== null
            ? {
                color_theme: {
                  ...(currentConfig.ui.colorTheme.light !== null ? { light: currentConfig.ui.colorTheme.light } : {}),
                  ...(currentConfig.ui.colorTheme.dark !== null ? { dark: currentConfig.ui.colorTheme.dark } : {}),
                },
              }
            : {}),
        }
      : undefined,
    conversationSearch: settings.conversationSearch,
    conversations: settings.conversations,
    memory: settings.memory
      ? {
          extraction: {
            provider: settings.memory.provider || undefined,
            model: settings.memory.model || undefined,
            per_day_cost_cap_usd: settings.memory.per_day_cost_cap_usd,
            fallback_chain: settings.memory.fallback_chain ?? (settings.memory.fallback_provider && settings.memory.fallback_model
              ? [{ provider: settings.memory.fallback_provider, model: settings.memory.fallback_model }]
              : undefined),
          },
          features: {
            observations: settings.memory.observations_enabled,
            prompt_time_injection: settings.memory.prompt_time_injection_enabled,
          },
          rollup_pending_threshold: settings.memory.rollup_pending_threshold,
          sidebar_refresh_interval_ms: settings.memory.sidebar_refresh_interval_ms,
          worker_concurrency: settings.memory.worker_concurrency,
        }
      : undefined,
    background_ai: settings.background_ai
      ? {
          cheap_mode: settings.background_ai.cheap_mode,
          features: settings.background_ai.features,
        }
      : undefined,
    tracker_keys: settings.tracker_keys,
    telemetry: settings.telemetry
      ? {
          enabled: settings.telemetry.enabled,
          // PAN-4264: written only when it is or was on, so saves do not add the key everywhere.
          ...(settings.telemetry.operatorGrouping === true || currentConfig.telemetry?.operator_grouping
            ? { operator_grouping: settings.telemetry.operatorGrouping === true }
            : {}),
        }
      : undefined,
    experimental: settings.experimental
      ? {
          experimentalFeatures: settings.experimental.experimentalFeatures,
          claudeCodeChannels: settings.experimental.claudeCodeChannels,
          claudeCodeChannelsMcp: settings.experimental.claudeCodeChannelsMcp,
          streamdownRenderer: settings.experimental.streamdownRenderer,
          showHarnessModelPermutations: settings.experimental.showHarnessModelPermutations,
        }
      : undefined,
    claude: settings.claude?.permissionMode
      ? { permissionMode: settings.claude.permissionMode }
      : undefined,
    codex: settings.codex?.permissionMode
      ? { permissionMode: settings.codex.permissionMode }
      : undefined,
    remote: settings.remote,
    dashboard: settings.dashboard,
    harnesses: settings.harnesses,
    display: settings.display ? { currency: settings.display.currency?.toUpperCase(), locale: settings.display.locale } : undefined,
    network: networkConfigForSave(settings.network, currentConfig.network),
    usage: settings.usage,
    tiered_execution: tieredExecutionConfigForSave(settings.tiered_execution, {
      providerAuth: currentConfig.providerAuth,
      workhorses: { ...currentConfig.workhorses, ...(settings.workhorses ?? {}) },
    }),
  };

  await storeGatewayKeys(gateways);
  await writeYamlConfigPreservingComments(yamlConfig, gateways);
  await finishGatewaySave(gateways);

  // Clear the cache because rapid writes or coarse filesystem mtime resolution can miss invalidation.
  clearConfigCache();
  invalidateRemoteAccessConfig();
  invalidateDisplayConfig();
  invalidatePlanUsageConfig();
  await applyDataModeSetting();
  await synchronizeAnalyticsServices();
  // PAN-4264: turning operator grouping on derives the hash (one gh call).
  if (settings.telemetry?.operatorGrouping === true) void ensureOperatorHash();
}

/** Merge `updates` into the current API settings and persist them. */
async function updateSettingsApi(updates: Partial<ApiSettingsConfig>): Promise<ApiSettingsConfig> {
  const current = loadSettingsApi();

  // Merge updates
  const merged: ApiSettingsConfig = {
    workhorses: {
      ...current.workhorses,
      ...updates.workhorses,
    },
    roles: mergeRoles(current.roles, updates.roles),
    models: {
      ...current.models,
      ...updates.models,
      providers: {
        ...current.models.providers,
        ...updates.models?.providers,
      },
      provider_harnesses: {
        ...current.models.provider_harnesses,
        ...updates.models?.provider_harnesses,
      },
    },
    api_keys: {
      ...current.api_keys,
      ...updates.api_keys,
    },
    agents: {
      ...current.agents,
      ...updates.agents,
      rtk: {
        ...current.agents?.rtk,
        ...updates.agents?.rtk,
      },
    },
    tts: {
      ...current.tts,
      ...sanitizeApiTtsConfig(updates.tts),
    },
    tts_summarizer: {
      ...current.tts_summarizer,
      ...updates.tts_summarizer,
    },
    openrouter: {
      ...current.openrouter,
      ...updates.openrouter,
    },
    tmux: {
      ...current.tmux,
      ...updates.tmux,
    },
    ui: {
      ...current.ui,
      ...updates.ui,
    },
    conversationSearch: {
      ...current.conversationSearch,
      ...updates.conversationSearch,
    },
    conversations: {
      ...current.conversations,
      ...updates.conversations,
    },
    memory: {
      ...current.memory,
      ...updates.memory,
    },
    background_ai: {
      cheap_mode: updates.background_ai?.cheap_mode ?? current.background_ai?.cheap_mode,
      features: {
        ...current.background_ai?.features,
        ...updates.background_ai?.features,
      },
    },
    tracker_keys: {
      ...current.tracker_keys,
      ...updates.tracker_keys,
    },
    telemetry: mergeApiTelemetrySettings(current.telemetry, updates.telemetry),
    experimental: {
      ...current.experimental,
      ...updates.experimental,
    },
    claude: {
      ...current.claude,
      ...updates.claude,
    },
    codex: {
      ...current.codex,
      ...updates.codex,
    },
    remote: {
      ...current.remote,
      ...updates.remote,
    },
    dashboard: { ...current.dashboard, ...updates.dashboard },
    harnesses: { ...current.harnesses, ...updates.harnesses },
    display: { ...current.display, ...updates.display },
    network: { ...current.network, ...updates.network },
    usage: { ...current.usage, ...updates.usage },
  };

  // Save and return
  await saveSettingsApi(merged);
  return merged;
}

/** Set (or clear) one provider's API key in the API settings. */
export async function updateProviderApiKey(
  provider: 'openai' | 'voyage' | 'google' | 'minimax' | 'zai' | 'kimi' | 'mimo' | 'openrouter' | 'nous' | 'dashscope' | 'xai',
  apiKey?: string
): Promise<ApiSettingsConfig> {
  return updateSettingsApi({
    api_keys: {
      [provider]: apiKey,
    },
  });
}

/**
 * Validation result with errors and warnings
 */
export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Validate settings from API format
 *
 * Returns errors for invalid settings and warnings for deprecated model IDs.
 */
export function validateSettingsApi(settings: ApiSettingsConfig): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Validate providers
  if (!settings.models?.providers) {
    errors.push('Missing providers configuration');
  } else {
    // At least one provider must be enabled
    const enabledCount = Object.values(settings.models.providers).filter(Boolean).length;
    if (enabledCount === 0) {
      errors.push('At least one provider must be enabled');
    }
  }

  if (settings.models?.provider_harnesses !== undefined) {
    if (!isRecord(settings.models.provider_harnesses)) {
      errors.push('models.provider_harnesses must be an object');
    } else {
      for (const [provider, harness] of Object.entries(settings.models.provider_harnesses)) {
        if (!MODEL_PROVIDERS.includes(provider as ApiModelProvider)) {
          errors.push(`Unknown provider harness entry "${provider}"`);
          continue;
        }
        if (harness !== undefined && harness !== '' && !(typeof harness === 'string' && KNOWN_HARNESSES.has(harness))) {
          errors.push(`models.provider_harnesses.${provider} must be claude-code, pi, ohmypi, codex, acp, kimi-code, opencode, muse, prime-agent, grok, antigravity, or empty string`);
        } else if (provider === 'google' && harness && harness !== 'antigravity') {
          // PAN-7431 D-7: Settings sends the whole form, so a value that is already saved must not block other changes.
          const carried = loadConfigSync()?.config.providerHarnesses?.google === harness;
          (carried ? warnings : errors).push(`models.provider_harnesses.google is ${harness}. ${GEMINI_ANTIGRAVITY_ONLY_REASON}`);
        }
      }
    }
  }

  validateGatewaySettings(settings.models?.custom_gateways, errors);

  validateWorkhorsesAndRoles(settings, errors, warnings);

  const currentJevConfig = loadConfigSync()?.config;
  for (const problem of jevToggleProblems(settings.background_ai?.features ?? {}, currentJevConfig && {
    model: currentJevConfig.jev?.model,
    features: currentJevConfig.backgroundAi?.features,
  })) {
    (problem.level === 'error' ? errors : warnings).push(problem.message);
  }

  // Validate gemini thinking level
  if (settings.models?.gemini_thinking_level !== undefined) {
    const level = settings.models.gemini_thinking_level;
    if (level < 1 || level > 4) {
      errors.push('Gemini thinking level must be between 1 and 4');
    }
  }

  if (settings.agents !== undefined) {
    if (!isRecord(settings.agents)) {
      errors.push('agents must be an object');
    } else {
      if (settings.agents.rtk !== undefined) {
        if (!isRecord(settings.agents.rtk)) {
          errors.push('agents.rtk must be an object');
        } else if (settings.agents.rtk.enabled !== undefined && typeof settings.agents.rtk.enabled !== 'boolean') {
          errors.push('agents.rtk.enabled must be a boolean');
        }
      }
    }
  }

  if (settings.memory !== undefined) {
    if (settings.memory.per_day_cost_cap_usd !== undefined && settings.memory.per_day_cost_cap_usd < 0) {
      errors.push('memory.per_day_cost_cap_usd must be greater than or equal to 0');
    }
    if (settings.memory.rollup_pending_threshold !== undefined && (!Number.isInteger(settings.memory.rollup_pending_threshold) || settings.memory.rollup_pending_threshold < 1)) {
      errors.push('memory.rollup_pending_threshold must be a positive integer');
    }
    if (settings.memory.sidebar_refresh_interval_ms !== undefined && (!Number.isInteger(settings.memory.sidebar_refresh_interval_ms) || settings.memory.sidebar_refresh_interval_ms < 1)) {
      errors.push('memory.sidebar_refresh_interval_ms must be a positive integer');
    }
    if (settings.memory.worker_concurrency !== undefined && (!Number.isInteger(settings.memory.worker_concurrency) || settings.memory.worker_concurrency < 1)) {
      errors.push('memory.worker_concurrency must be a positive integer');
    }
  }

  if (settings.telemetry !== undefined) errors.push(...validateApiTelemetryConfig(settings.telemetry));

  // Validate experimental flags — every flag must be a boolean if present.
  if (settings.experimental !== undefined) {
    if (typeof settings.experimental !== 'object' || settings.experimental === null) {
      errors.push('experimental must be an object');
    } else {
      const experimental = settings.experimental as { experimentalFeatures?: unknown; claudeCodeChannels?: unknown; claudeCodeChannelsMcp?: unknown; streamdownRenderer?: unknown; showHarnessModelPermutations?: unknown };
      if (experimental.experimentalFeatures !== undefined && typeof experimental.experimentalFeatures !== 'boolean') {
        errors.push('experimental.experimentalFeatures must be a boolean');
      }
      if (experimental.claudeCodeChannels !== undefined && typeof experimental.claudeCodeChannels !== 'boolean') {
        errors.push('experimental.claudeCodeChannels must be a boolean');
      }
      if (experimental.claudeCodeChannelsMcp !== undefined && typeof experimental.claudeCodeChannelsMcp !== 'boolean') {
        errors.push('experimental.claudeCodeChannelsMcp must be a boolean');
      }
      if (experimental.streamdownRenderer !== undefined && typeof experimental.streamdownRenderer !== 'boolean') {
        errors.push('experimental.streamdownRenderer must be a boolean');
      }
      if (experimental.showHarnessModelPermutations !== undefined && typeof experimental.showHarnessModelPermutations !== 'boolean') {
        errors.push('experimental.showHarnessModelPermutations must be a boolean');
      }
    }
  }

  if (settings.tts !== undefined) {
    if (!isRecord(settings.tts)) {
      errors.push('tts must be an object');
    } else {
      validateApiTtsConfigFields(settings.tts, errors);
    }
  }

  if (settings.remote !== undefined) {
    if (!isRecord(settings.remote)) {
      errors.push('remote must be an object');
    } else {
      if (
        settings.remote.resiliency_tier !== undefined &&
        settings.remote.resiliency_tier !== 'ephemeral' &&
        settings.remote.resiliency_tier !== 'durable'
      ) {
        errors.push('remote.resiliency_tier must be ephemeral or durable');
      }
      if (
        settings.remote.max_concurrent_agents !== undefined &&
        (!Number.isInteger(settings.remote.max_concurrent_agents) || settings.remote.max_concurrent_agents < 0)
      ) {
        errors.push('remote.max_concurrent_agents must be a non-negative integer');
      }
    }
  }

  if (settings.dashboard !== undefined) {
    if (!isRecord(settings.dashboard)) {
      errors.push('dashboard must be an object');
    } else if (
      settings.dashboard.require_token_mint !== undefined &&
      typeof settings.dashboard.require_token_mint !== 'boolean'
    ) {
      errors.push('dashboard.require_token_mint must be a boolean');
    }
  }
  validateHarnessesSettings(settings.harnesses, errors);
  validateDisplaySettings(settings.display, errors);
  validateNetworkSettings(settings.network, errors);
  validateUsageSettings(settings.usage, errors);

  if (settings.tiered_execution !== undefined) {
    const { config: currentConfig } = loadConfigSync();
    const tieredExecutionError = validateTieredExecutionSettings(settings.tiered_execution, {
      providerAuth: currentConfig.providerAuth,
      // PAN-4191: tier refs deref through the slots this same save writes.
      workhorses: { ...currentConfig.workhorses, ...(isRecord(settings.workhorses) ? settings.workhorses : {}) },
    });
    if (tieredExecutionError) errors.push(tieredExecutionError);
  }

  if (settings.ui?.theme !== undefined && !isDesignLanguage(settings.ui.theme)) {
    errors.push(`ui.theme ${DESIGN_LANGUAGE_RULE}`);
  } else if (
    // PAN-3410 review finding (cycle 9): PUT /api/settings validated an
    // explicit theme change, then silently discarded it and reported success
    // — saveSettingsApiPromiseUnlocked's honorThemeFromSettings gate (cycle 8)
    // never lets the general save path write it. Rejecting an actual change
    // here at validation time makes that impossible, while a caller that
    // echoes back the theme it already read (the common whole-document
    // round trip) is unaffected — only a genuine attempted change is rejected.
    settings.ui?.theme !== undefined &&
    settings.ui.theme !== loadConfigSync().config.ui.theme
  ) {
    errors.push('ui.theme cannot be changed through PUT /api/settings — use PUT /api/settings/design-language instead');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Get optimal default settings (for "Restore optimal defaults" feature)
 */
export function getOptimalDefaultsApi(): ApiSettingsConfig {
  return {
    workhorses: { ...DEFAULT_WORKHORSES },
    roles: seededRoles({ roles: undefined }),
    models: {
      providers: {
        anthropic: true,
        openai: false,
        google: false,
        minimax: false,
        zai: false,
        kimi: true, // Kimi used for exploration, testing, and documentation
        mimo: false,
        openrouter: false,
        nous: false,
        dashscope: false,
        meta: false,
      },
      gemini_thinking_level: 3,
    },
    api_keys: {},
    tracker_keys: {},
  };
}

/**
 * MiniMax-optimized defaults: M4 for the expensive slot, M3.1 Flash for the others, Anthropic disabled
 */
export function getMiniMaxDefaultsApi(): ApiSettingsConfig {
  return {
    workhorses: {
      expensive: 'MiniMax-M4',
      mid: 'MiniMax-M3.1-Flash',
      cheap: 'MiniMax-M3.1-Flash',
    },
    roles: seededRoles({ roles: undefined }),
    models: {
      providers: {
        anthropic: false,
        openai: false,
        google: false,
        zai: false,
        kimi: false,
        minimax: true,
        mimo: false,
        openrouter: false,
        nous: false,
        dashscope: false,
        meta: false,
      },
      gemini_thinking_level: 3,
    },
    api_keys: {},
    tracker_keys: {},
  };
}

/** Persist the OpenRouter favourite model ids in the API settings. */
export async function saveOpenRouterFavorites(favorites: string[]): Promise<void> {
  const current = loadSettingsApi();
  await saveSettingsApi({
    ...current,
    openrouter: { ...current.openrouter, favorites },
  });
}

/**
 * Single-field `ui.theme` (Overdeck Theme — Ledger/Broadsheet) write.
 *
 * The frontend's `useDesignLanguage` hook calls this directly instead of
 * fetching the whole settings document and PUTting it back with only the
 * theme changed: that GET-then-PUT round trip leaves a client-round-trip-sized
 * window in which a concurrent settings save (another tab, or the top-level
 * Settings form) commits, then gets silently overwritten by this save's now-stale
 * snapshot of every other field (PAN-3410 review finding — no-loss guarantee,
 * FR-7, cycle 5). That alone still left an in-process race: the read below
 * and `saveSettingsApiPromiseUnlocked`'s own write must both run as one turn
 * of `runSettingsWriteSerialized` — its own module comment above explains
 * why the read cannot happen before entering the queue (cycle 6). Passing
 * `honorThemeFromSettings: true` is what actually lets this call's `theme`
 * reach disk at all — every other caller of `saveSettingsApiPromiseUnlocked`
 * defaults to `false` and can never write a client-materialized theme snapshot,
 * however fresh it looked when constructed (cycle 8).
 */
export async function saveDesignLanguage(theme: DesignLanguage): Promise<void> {
  await runSettingsWriteSerialized(async () => {
    const current = loadSettingsApi();
    await saveSettingsApiPromiseUnlocked({
      ...current,
      ui: { ...current.ui, theme },
    }, { honorThemeFromSettings: true });
  });
}

/** Save or remove (null) one custom gateway as one serialized settings turn (PAN-8204). */
export async function saveCustomGateway(name: string, gateway: ApiGateways[string]): Promise<void> {
  await runSettingsWriteSerialized(async () => {
    const current = loadSettingsApi();
    await saveSettingsApiPromiseUnlocked({ ...current, models: { ...current.models, custom_gateways: { [name]: gateway } } });
  });
}

/** Turn on `dashboard.require_token_mint` (PAN-1254 D-2) as one serialized settings turn. */
export async function saveRequireTokenMint(): Promise<void> {
  await runSettingsWriteSerialized(async () => {
    const current = loadSettingsApi();
    await saveSettingsApiPromiseUnlocked({ ...current, dashboard: { ...current.dashboard, require_token_mint: true } });
  });
}

/** Save the Jira token, e-mail and site address that were checked (PAN-8217) as one serialized settings turn; what is absent stays as it is. */
export async function saveJiraToken(keys: Pick<NonNullable<ApiSettingsConfig['tracker_keys']>, 'jira' | 'jira_email' | 'jira_base_url'>): Promise<void> {
  await runSettingsWriteSerialized(async () => {
    const current = loadSettingsApi();
    await saveSettingsApiPromiseUnlocked({ ...current, tracker_keys: { ...current.tracker_keys, ...keys } });
  });
}

/**
 * Get OpenRouter favorites from config
 */
export function getOpenRouterFavorites(): string[] {
  const settings = loadSettingsApi();
  return settings.openrouter?.favorites ?? [];
}
