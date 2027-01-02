import type { NormalizedCavemanConfig } from '../config-yaml.js';
import { loadConfigSync as loadYamlConfig, resolveModel } from '../config-yaml.js';
import { readCavemanVariant } from '../caveman/workspace.js';
import { getCliproxyClientEnv } from '../cliproxy.js';
import { normalizeModelOverride, requireModelOverride } from '../model-validation.js';
import { SUBSCRIPTION_ONLY_OPENAI_MODELS } from '../openai-auth-models.js';
import { ensureOpenAICompatibleProxyRunning } from '../openai-compatible-proxy.js';
import { openAiRoute } from '../openai-route.js';
import { validateProviderHealth } from '../provider-health.js';
import { getProviderEnv, getProviderForModel } from '../providers.js';
import { GEMINI_ANTIGRAVITY_ONLY_REASON } from '../antigravity-models.js';
import { CLAUDE_CODE_OPENAI_KEY_REASON, GeminiHarnessError, googleHarnessRefusal } from '../harness-policy.js';
import { restrictOwner } from '../fleet/owner-restrict.js';
import { launchGateway } from '../fleet/gateway-launch.js';
import { isGatewayModel } from '../fleet/gateway-model-id.js';
import { getOllamaLaunchEnv } from './ollama-launch-env.js';
import { CLIPROXY_GPT56_CONTEXT_WINDOW, CLIPROXY_GPT56_LONG_CONTEXT_WINDOW, GPT56_LONG_CONTEXT_VARIANTS, OPENROUTER_MODEL_CONTEXT_WINDOWS, hasModelCapability, getModelCapability, resolveModelId } from '../model-capabilities.js';
import type { Role } from './agent-state.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import type { RuntimeName } from '../runtimes/types.js';

/** Map abstract/future model names to CLIProxy-supported names.
 *  The CLIProxy registry has gpt-5.4 but not gpt-5.4-pro. */
export const CLI_PROXY_MODEL_ALIASES: Record<string, string> = {
  'gpt-5.5-pro': 'gpt-5.5',
  'gpt-5.4-pro': 'gpt-5.4',
};

/** The model's provider needs an API key, and none is configured. */
export class ProviderKeyMissingError extends Error {
  constructor(readonly provider: string, message: string) {
    super(message);
    this.name = 'ProviderKeyMissingError';
  }
}

/** The launch needs the ChatGPT sign-in of Codex: nobody is signed in, and no API key that this harness takes helps. */
export class ChatGptSignInMissingError extends Error {
  override readonly name = 'ChatGptSignInMissingError';
}

/**
 * Get provider-specific env vars (BASE_URL, AUTH_TOKEN) for a model.
 * Reads the current API key from settings so resumed/recovered agents
 * always use the latest key.
 */
export async function getProviderEnvForModel(
  model: string,
  harness?: RuntimeName,
  platform: NodeJS.Platform = process.platform,
): Promise<Record<string, string>> {
  const provider = getProviderForModel(model);
  if (provider.name === 'anthropic') return {};
  // PAN-8204: checked here, exported by getProviderExportsForModel; a caller without a harness means Claude Code.
  if (provider.name === 'custom') {
    await launchGateway(model, harness ?? 'claude-code');
    return {};
  }
  // Muse owns login/API credentials; keep them out of Claude's environment.
  if (provider.name === 'meta' && harness === 'muse') return {};
  // agy owns its credential; the ACP host resolves it before launch (PAN-5587 D5, PAN-6434).
  if (harness === 'antigravity') return {};
  // PAN-7431: no other harness runs Gemini. A caller without a harness means Claude Code.
  if (provider.name === 'google') {
    throw new GeminiHarnessError(googleHarnessRefusal(harness ?? 'claude-code', model) ?? GEMINI_ANTIGRAVITY_ONLY_REASON);
  }

  // PAN-1837 review fix: native kimi-code auth is host-owned via `kimi login`
  // (~/.kimi-code/config.toml) — it does not need config.apiKeys.kimi at all.
  // Without this short-circuit, a correctly logged-in operator with no
  // apiKeys.kimi configured hit "No API key configured for Kimi" (line ~81
  // below) before ever reaching getProviderEnvSync's own isKimiCode gate,
  // which only skips the Anthropic-compat env — it never bypassed this
  // upstream API-key requirement.
  if (provider.name === 'kimi' && harness === 'kimi-code') {
    return getProviderEnv(provider, '', harness);
  }

  const { config } = loadYamlConfig();

  // Local Ollama needs no API key and builds its whole env from a live preflight.
  if (provider.name === 'ollama') {
    return getOllamaLaunchEnv(model, config.ollama);
  }

  // OpenRouter API key is stored in config.yaml under providers.openrouter.api_key
  if (provider.name === 'openrouter') {
    const apiKey = config.apiKeys.openrouter;
    if (apiKey) {
      return getProviderEnv(provider, apiKey, harness);
    }
    throw new ProviderKeyMissingError(provider.name, `OpenRouter API key not configured. Add your key in Settings → Providers → OpenRouter before using model "${model}".`);
  }

  const apiKey = config.apiKeys[provider.name as keyof typeof config.apiKeys];

  if (provider.name === 'openai') {
    const route = await openAiRoute(model, harness);
    if (route.kind === 'chatgpt') {
      // PAN-8322: Codex uses its own sign-in, so on Windows no launch downloads CLIProxy for it.
      if (platform === 'win32' && getHarnessBehavior(harness).capabilities.planAccountRoute === 'codex-native') return {};
      // Route through the local CLIProxyAPI sidecar using the user's
      // ChatGPT subscription OAuth tokens. Claude Code sees a normal
      // Anthropic-compatible endpoint and never needs an API key.
      return await getCliproxyClientEnv();
    }
    // PAN-8535: Pi and Oh My Pi sign in themselves; without a key here the launcher picks `openai-codex`.
    if (route.kind === 'own-login') return {};
    // PAN-8474: Codex reads its key from the agent's own auth.json (codex/api-key-auth.ts), never from the environment.
    const { usesCodexHome, launchCommandKind } = getHarnessBehavior(harness);
    const readsKeyFromEnv = launchCommandKind === 'ohmypi-rpc';
    if (route.kind === 'api-key') {
      if (usesCodexHome) return {};
      if (readsKeyFromEnv) return { OPENAI_API_KEY: route.key };
      throw new ChatGptSignInMissingError(CLAUDE_CODE_OPENAI_KEY_REASON);
    }
    if (route.keyWithheld && (usesCodexHome || readsKeyFromEnv)) {
      throw new ChatGptSignInMissingError(
        `OpenAI model "${model}" runs on your ChatGPT sign-in, and that does not work now. ` +
        'Sign in again under Settings → Providers → OpenAI. Overdeck does not use your API key instead, because OpenAI bills it by use.',
      );
    }
    throw new ChatGptSignInMissingError(
      (usesCodexHome || readsKeyFromEnv) && !SUBSCRIPTION_ONLY_OPENAI_MODELS.has(model)
        ? `OpenAI model "${model}" needs a ChatGPT subscription sign-in or an OpenAI API key. Add one under Settings → Providers → OpenAI.`
        : `Codex/ChatGPT subscription login required for OpenAI model "${model}". Sign in under Settings → Providers → OpenAI.`,
    );
  }

  if (apiKey) {
    if (provider.name === 'nous') {
      await ensureOpenAICompatibleProxyRunning();
    }
    await validateProviderHealth(model, apiKey);
    return getProviderEnv(provider, apiKey, harness);
  }

  throw new ProviderKeyMissingError(provider.name, `No API key configured for ${provider.displayName}. Configure it in Settings before using model "${model}".`);
}

/**
 * Get bash export lines for provider env vars (for use in launcher scripts).
 * Returns empty string for Anthropic models.
 */
const PROVIDER_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'API_TIMEOUT_MS',
  'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
  // Pi-native provider env vars (bridged from Overdeck settings so Pi can auth)
  'KIMI_API_KEY',
  'MINIMAX_API_KEY',
  'ZAI_API_KEY',
  'MIMO_API_KEY',
  'XIAOMI_TOKEN_PLAN_SGP_API_KEY',
  'OPENROUTER_API_KEY',
  'NOUS_API_KEY',
  'DASHSCOPE_API_KEY',
  'XAI_API_KEY',
  'QUANTUMLLAMA_API_KEY',
] as const;

// PAN-3057: the harness pin and the capability table are ONE number now. They
// used to disagree (372K here, 150K in model-capabilities), so the dashboard
// meter and the Deacon's proactive compaction scored GPT-5.6 agents against a
// window 2.5x smaller than the one the harness was actually given.
// PAN-3388: bare ids pin to the 272K billing tier; [372k] variants opt into
// the long window at 2x-input/1.5x-output quota burn past 272K.
// The GPT-6 family (astra, sol, luna, 6.1 sol, 6.1 terra, 6.2 astra, 6.2 sol) shares the 272K billing tier and the 872K
// raw ceiling with GPT-5.6 (Codex catalog, 2026-09-07 / 0.157.1), so it takes the same pin. The
// set name is kept for continuity with PAN-3057/PAN-3388.
// gpt-6.1-terra joined after CLIProxy 7.3.16 served it under ChatGPT sign-in on 2026-11-11 (PAN-4634).
// gpt-6.2-astra and gpt-6.2-sol joined after CLIProxy 8.0.71 listed and served both on 2026-11-18 (PAN-5522).
// gpt-6-rosalind and gpt-6-astra-law are deliberately absent: CLIProxy does not list them (PAN-4826 D6, re-checked 2026-11-11). Their claude-code policy still resolves to 272K through the capability fallthrough below.
const GPT_56_MODELS = new Set(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']);
const GPT_56_LONG_MODELS = new Set(Object.keys(GPT56_LONG_CONTEXT_VARIANTS));

interface ClaudeCodeContextPolicy {
  autoCompactWindow?: number;
  maxContextTokens?: number;
}

export function getClaudeCodeContextPolicyForModel(model: string): ClaudeCodeContextPolicy {
  const provider = getProviderForModel(model);
  // Ollama's pins come from the warm-loaded window in getOllamaLaunchEnv; returning
  // a policy here too would export a second, contradictory pair of the same vars.
  if (provider.name === 'ollama') return {};
  // PAN-2441, PAN-7458: Anthropic models keep Claude Code's own compaction
  // limit. An exported value beats every Claude setting, so never export one.
  if (provider.name === 'anthropic') return {};

  const resolvedModel = resolveModelId(model);
  // OpenRouter models are unknown to Claude Code, which assumes a 200K window
  // for unrecognized ids. Pin both vars (K3 precedent — only
  // CLAUDE_CODE_MAX_CONTEXT_TOKENS is verified to lift the 200K assumption;
  // CLAUDE_CODE_AUTO_COMPACT_WINDOW keeps the PAN-2441 compaction pin aligned).
  if (provider.name === 'openrouter') {
    const openrouterWindow = OPENROUTER_MODEL_CONTEXT_WINDOWS[resolvedModel];
    if (openrouterWindow !== undefined) {
      return {
        autoCompactWindow: openrouterWindow,
        maxContextTokens: openrouterWindow,
      };
    }
    return {};
  }
  if (GPT_56_LONG_MODELS.has(resolvedModel)) {
    return {
      autoCompactWindow: CLIPROXY_GPT56_LONG_CONTEXT_WINDOW,
      maxContextTokens: CLIPROXY_GPT56_LONG_CONTEXT_WINDOW,
    };
  }
  if (GPT_56_MODELS.has(resolvedModel)) {
    return {
      autoCompactWindow: CLIPROXY_GPT56_CONTEXT_WINDOW,
      maxContextTokens: CLIPROXY_GPT56_CONTEXT_WINDOW,
    };
  }
  if (!hasModelCapability(resolvedModel)) return {};

  const contextWindow = getModelCapability(resolvedModel).contextWindow;
  // Unknown-to-Claude model IDs otherwise keep its smaller native budget.
  // Both ceilings must describe the same context shown in Overdeck's picker.
  return { autoCompactWindow: contextWindow, maxContextTokens: contextWindow };
}

/** PAN-5720: one launcher export, single-quoted so a `$` or backtick in a key never expands. */
export function providerExportLine(key: string, value: string): string {
  return `export ${key}='${value.replace(/'/g, `'\\''`)}'`;
}

/** PAN-8213: lines that drop the credentials of vendors with one writer, for a shell that `launchAgentPane` does not start. Before the exports of a model. */
export async function vendorUnsetLines(): Promise<string[]> {
  return (await restrictOwner())?.shellCommands() ?? [];
}

export async function getProviderExportsForModel(model: string, harness?: RuntimeName): Promise<string> {
  const envVars = await getProviderEnvForModel(model, harness);
  const gatewayEnv = isGatewayModel(model) ? (await launchGateway(model, harness ?? 'claude-code')).env : {};
  // PAN-8204: a gateway key of the dashboard's own environment reaches no agent that did not choose that gateway.
  const unsetLines = [...PROVIDER_ENV_KEYS.map(key => `unset ${key}`), 'unset "${!GATEWAY_@}"'];
  const contextPolicy = getClaudeCodeContextPolicyForModel(model);
  const env = { ...envVars, ...gatewayEnv };
  // PAN-8213: a key of a vendor with one writer goes here too, because the launcher sets these after the pane was cleaned.
  const exportLines = Object.entries((await restrictOwner())?.clean('model', env) ?? env).map(([k, v]) => providerExportLine(k, v));
  if (contextPolicy.maxContextTokens !== undefined) {
    exportLines.push(`export CLAUDE_CODE_MAX_CONTEXT_TOKENS="${contextPolicy.maxContextTokens}"`);
  }
  if (contextPolicy.autoCompactWindow !== undefined) {
    exportLines.push(`export CLAUDE_CODE_AUTO_COMPACT_WINDOW="${contextPolicy.autoCompactWindow}"`);
  }

  return [...unsetLines, ...exportLines].join('\n') + '\n';
}

/**
 * Build a sanitized env for programmatically spawning `claude`.
 *
 * The dashboard parent process may inherit provider env vars (e.g.
 * ANTHROPIC_BASE_URL pointing at the CLIProxy sidecar) that would mis-route
 * a child process targeting an Anthropic model. Launcher *scripts* strip
 * these via `unset` lines; programmatic spawns must do the same.
 *
 * Returns a copy of `baseEnv` (default: process.env) with all PROVIDER_ENV_KEYS
 * deleted, then overlaid with the correct provider env for `model`.
 */
export async function buildSpawnEnvForModel(
  model: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  const sanitized: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if ((PROVIDER_ENV_KEYS as readonly string[]).includes(k)) continue;
    sanitized[k] = v;
  }
  const allowed = (await restrictOwner())?.clean('terminal', sanitized) ?? sanitized;
  const providerEnv = await getProviderEnvForModel(model);
  const contextPolicy = getClaudeCodeContextPolicyForModel(model);
  return {
    ...allowed,
    ...providerEnv,
    ...(contextPolicy.maxContextTokens !== undefined ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextPolicy.maxContextTokens) } : {}),
    ...(contextPolicy.autoCompactWindow !== undefined ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(contextPolicy.autoCompactWindow) } : {}),
  };
}

/**
 * Get tmux -e flags for provider env vars (for use in tmux new-session).
 * Returns empty string for Anthropic models.
 */
export async function getProviderTmuxFlags(model: string): Promise<string> {
  const envVars = await getProviderEnvForModel(model);
  let flags = '';
  for (const [key, value] of Object.entries(envVars)) {
    flags += ` -e ${key}="${value.replace(/"/g, '\\"')}"`;
  }
  return flags;
}

/**
 * Build shell export lines to inject into a work agent's launcher.sh.
 *
 * Sets CAVEMAN_DEFAULT_MODE and OVERDECK_CAVEMAN_VARIANT so the caveman
 * SessionStart hook activates at the right intensity level and cost events
 * carry the A/B test variant.
 *
 * @param workspacePath  Absolute workspace path (to read stored variant)
 * @param config         Normalized caveman config from YamlConfig
 * @param isPlanning     True for planning agents — caveman always disabled there
 * @returns              Shell export lines to prepend to the launcher script
 */
export async function buildCavemanExports(
  workspacePath: string,
  config: NormalizedCavemanConfig,
  isPlanning: boolean
): Promise<string> {
  // Planning agents: never compress — output is user-facing
  if (isPlanning || !config.enabled) return '';

  const variant = await readCavemanVariant(workspacePath);

  // If this workspace's A/B variant is 'disabled', set variant for tracking but no mode
  if (variant === 'off') return '';
  if (variant === 'disabled') {
    return `export OVERDECK_CAVEMAN_VARIANT="${variant}"\n`;
  }

  // Work agents use the 'work' intensity mode
  const mode = config.modes.work;
  if (mode === 'off' || mode === 'disabled') return '';

  return `export CAVEMAN_DEFAULT_MODE="${mode}"\nexport OVERDECK_CAVEMAN_VARIANT="${variant}"\n`;
}

/**
 * Determine which model to use for a role-based work agent.
 *
 * Priority:
 * 1. Explicitly provided model (options.model)
 * 2. Role routing via config.yaml roles/workhorses (defaults to work)
 *
 * Resolution failures propagate as spawn-time errors. Per PAN-1048 PRD:
 * invalid workhorse references and unresolved role configs must fail loudly
 * at config-load/spawn time, not silently fall back to a hidden default
 * model. Defaults are seeded into the config when entries are absent
 * (DEFAULT_WORKHORSES / DEFAULT_ROLES) — anything that still raises here
 * is a real configuration bug the user must see.
 */
/**
 * Models that are known-broken for autonomous *work* agents and must never be
 * used to spawn one, even if a project pins them in config. The gate fails
 * loudly for the work role when the model wasn't an explicit per-spawn override.
 *
 * Empty as of PAN-1584: gpt-5.5 used to wedge at launch with CLIProxy "System
 * messages are not allowed", which was a stale CLIProxyAPI binary (6.9.45)
 * mis-translating Claude Code's request to the Codex backend. Upgrading the
 * pinned CLIProxyAPI to v7.1.39 (+ a version-aware installer) fixed it; gpt-5.5
 * work agents now launch clean under the claude-code harness. The mechanism is
 * retained for any future known-broken model. (Pi-harness gpt-5.5 was not
 * re-verified in this pass — re-add 'gpt-5.5' here if a Pi init hang resurfaces.)
 */
const WORK_AGENT_BROKEN_MODELS = new Set<string>([]);

export function determineModel(options: { model?: string; role?: Role; spawnKey?: string } = {}): string {
  const modelOverride = normalizeModelOverride(options.model);
  const resolved = modelOverride
    ? modelOverride
    : requireModelOverride(resolveModel(options.role ?? 'work', undefined, loadYamlConfig().config, options.spawnKey));

  // Work-agent safety net: a config pin (or smart-selection) must not spawn a
  // work agent on a model that is known to wedge for the work role. Fail loudly
  // rather than launch a dead agent or silently substitute another model. Only
  // applies to the work role and only when the model wasn't an explicit,
  // deliberate per-spawn override.
  const role = options.role ?? 'work';
  if (role === 'work' && !modelOverride && WORK_AGENT_BROKEN_MODELS.has(resolved)) {
    throw new Error(
      `Resolved work model "${resolved}" is known-broken for work agents. ` +
      'Set roles.work.model to a working model in config.yaml, or pass an explicit --model override.',
    );
  }

  return resolved;
}
