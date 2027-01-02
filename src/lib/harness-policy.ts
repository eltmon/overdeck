/**
 * Harness policy gate (PAN-636 + PAN-1067 + PAN-1989 + PAN-5212 + PAN-7431).
 *
 * Single source of truth for "is this {harness, model, authMode} combination
 * allowed?". Every spawn entry point and every harness/model picker UI MUST
 * call canUseHarnessSync() before showing or accepting an option, so a stale
 * setting cannot bypass the rule.
 *
 * Rules:
 *   1. gpt-5.5 and gpt-5.6-luna require ChatGPT subscription auth — OpenAI does
 *      not expose them via the standard API-key endpoint. (PAN-1067) GPT-5.6 Sol
 *      and Terra are the opposite: OpenAI took them out of the ChatGPT sign-in on
 *      2026-12-02, so they need an API key. (PAN-8044)
 *   2. pi or ohmypi running an Anthropic model under Anthropic *subscription*
 *      auth is blocked (Claude Code subscription terms forbid using the
 *      Anthropic subscription with non-Anthropic harnesses). pi is a
 *      third-party client like omp; with an Anthropic API key both are allowed
 *      (PAN-5212, .pan/pi-vs-omp.md "Terms of service").
 *   3. prime-agent running an Anthropic model under Anthropic *subscription*
 *      auth is blocked for the same Terms-of-Service reason as rule 2
 *      (PAN-3668). Every other prime-agent cell follows the model-level rules.
 *   4. A harness with no explicit rule below is denied, never allowed by
 *      default, so a new RuntimeName cannot bypass rules 2 and 3 silently.
 *   5. Under ChatGPT sign-in, some OpenAI models need a Codex CLI version
 *      newer than what the host has installed (PAN-4363) — OpenAI's backend
 *      rejects them below that version. The caller supplies the installed
 *      version via `context.codexCliVersion`; without it, this rule cannot
 *      fire and the cell is allowed.
 *   6. A Google model runs only on antigravity, and only when Antigravity
 *      serves it (PAN-7431). This rule runs first, so every harness returns the
 *      same text. The launch preflight (harness-binary.ts) applies it again
 *      through googleHarnessRefusal(), for relaunches on a stored harness.
 *      The rule follows the model's family too: a Gemini model that the Grok CLI
 *      offers under its own provider is refused the same way (PAN-8580).
 *
 *   7. kimi-code and acp do not run Kimi K3.2 Flash: the installed Kimi CLI does
 *      not list it (PAN-8044, CP-1 in docs/MODEL-CONTEXT-AUDIT.md).
 *   8. A custom gateway's model runs only on a harness whose `customGateway`
 *      capability is true (PAN-8204).
 *   9. claude-code runs OpenAI models only with a ChatGPT sign-in, never with an
 *      API key (PAN-8474).
 *
 * Allowed cells (modulo rules 1, 6, 7, 8 and 9):
 *   - claude-code + any provider + any authMode -> allowed
 *   - pi/ohmypi + non-Anthropic provider + any authMode -> allowed
 *   - pi/ohmypi + Anthropic provider + api-key -> allowed
 *   - pi/ohmypi + Anthropic provider + subscription -> BLOCKED
 *   - pi/ohmypi + Anthropic provider + undefined authMode -> allowed (no
 *     subscription is in play, so the ToS bar is not engaged)
 */

import { codexModelMinimumVersion, compareVersions, formatCodexTooOldMessage } from './codex/model-floors.js'
import { isGatewayModel } from './fleet/gateway-model-id.js'
import { getHarnessBehavior } from './runtimes/behavior.js'
import type { RuntimeName } from './runtimes/types.js'
import type { AuthMode } from './subscription-types.js'
import { getProviderForModel } from './providers.js'
import { API_KEY_ONLY_OPENAI_MODELS, SUBSCRIPTION_ONLY_OPENAI_MODELS } from './openai-auth-models.js'
import { antigravityModelIds, GEMINI_ANTIGRAVITY_ONLY_REASON, geminiNotServedReason, isAntigravityModel } from './antigravity-models.js'

export type HarnessPolicyDecision = {
  allowed: boolean
  reason?: string
}

/**
 * Host facts the pure harness policy cannot read itself (PAN-4363). Defined
 * here (not in ./codex/policy-context.js, which resolves it) so canUseHarness
 * needs no import from that module — resolving it does I/O through
 * harness-binary.js/config-yaml.js, which would otherwise close a cycle back
 * through agents/tier-table.js's own import of canUseHarness.
 */
export interface HarnessPolicyContext {
  /** Installed Codex CLI version; set only when a codex floor could apply. */
  codexCliVersion?: string
  /** The Codex binary that reported `codexCliVersion` (PAN-6891). */
  codexBinaryPath?: string
  /** The command that updates that binary (PAN-6891). */
  codexUpdateCommand?: string
}

const ALLOWED: HarnessPolicyDecision = { allowed: true }

/**
 * Every RuntimeName the policy covers. The `satisfies` clause makes a new
 * RuntimeName without an entry here a type error; tests iterate this list to
 * check that each harness has a real decision.
 */
export const POLICY_RUNTIME_NAMES = Object.keys({
  'claude-code': true,
  pi: true,
  ohmypi: true,
  codex: true,
  acp: true,
  'kimi-code': true,
  opencode: true,
  muse: true,
  'prime-agent': true,
  grok: true,
  antigravity: true,
} satisfies Record<RuntimeName, true>) as RuntimeName[]

const OHMYPI_ANTHROPIC_SUBSCRIPTION_BLOCK: HarnessPolicyDecision = {
  allowed: false,
  reason:
    'Claude Code subscription Terms of Service restrict Anthropic models to the Claude Code harness — ohmypi cannot run Anthropic models under subscription auth. ' +
    'To proceed, switch the Anthropic provider to API-key auth, or pick a non-Anthropic model for ohmypi.',
}

/** Canonical reason returned for the blocked cell (exposed for tests + UI). */
export const OHMYPI_ANTHROPIC_SUBSCRIPTION_BLOCK_REASON = OHMYPI_ANTHROPIC_SUBSCRIPTION_BLOCK.reason!

const PI_ANTHROPIC_SUBSCRIPTION_BLOCK: HarnessPolicyDecision = {
  allowed: false,
  reason:
    'Claude Code subscription Terms of Service restrict Anthropic models to the Claude Code harness — pi cannot run Anthropic models under subscription auth. ' +
    'To proceed, switch the Anthropic provider to API-key auth, or pick a non-Anthropic model for pi.',
}

/** Canonical reason returned for the blocked pi cell (exposed for tests + UI). */
export const PI_ANTHROPIC_SUBSCRIPTION_BLOCK_REASON = PI_ANTHROPIC_SUBSCRIPTION_BLOCK.reason!

const PRIME_AGENT_ANTHROPIC_SUBSCRIPTION_BLOCK: HarnessPolicyDecision = {
  allowed: false,
  reason:
    'Claude Code subscription Terms of Service restrict Anthropic models to the Claude Code harness — Prime Agent cannot run Anthropic models under subscription auth. ' +
    'To proceed, switch the Anthropic provider to API-key auth, or pick a non-Anthropic model for Prime Agent.',
}

/** Canonical reason returned for the blocked prime-agent cell (exposed for tests + UI). */
export const PRIME_AGENT_ANTHROPIC_SUBSCRIPTION_BLOCK_REASON = PRIME_AGENT_ANTHROPIC_SUBSCRIPTION_BLOCK.reason!

/** PAN-5587 D9, PAN-6468 D5: Antigravity runs only the ids its CLI can serve. */
export const ANTIGRAVITY_MODEL_BLOCK_REASON =
  `Antigravity runs only the models its CLI can serve: ${antigravityModelIds().join(', ')}. Select one of them, or another harness for this model.`;

const ACP_KIMI_ONLY_BLOCK: HarnessPolicyDecision = {
  allowed: false,
  reason: 'ACP currently supports the Kimi provider only. Pick a Kimi model or use the provider\'s supported harness.',
}

const KIMI_CODE_KIMI_ONLY_BLOCK: HarnessPolicyDecision = {
  allowed: false,
  reason: 'The Kimi Code harness runs Kimi (Moonshot) models only. Pick a Kimi model, or use the model\'s supported harness.',
}

const KIMI_NATIVE_ID_FOREIGN_HARNESS_BLOCK: HarnessPolicyDecision = {
  allowed: false,
  reason:
    'kimi-code/* model ids exist only in the native Kimi Code CLI catalog — no other harness can serve them. ' +
    'Pick a "— Kimi Code CLI" or "— ACP (Kimi Code)" row for this model, or switch to a bare Kimi id (e.g. k3), which every Kimi route accepts.',
}

/** Kimi Code CLI 2.11.1, `kimi provider list --json`, checked 2026-12-29 (PAN-8044 CP-1). */
const KIMI_CLI_WITHOUT_K32_FLASH_BLOCK: HarnessPolicyDecision = {
  allowed: false,
  reason: 'The installed Kimi Code CLI does not list K3.2 Flash. Use the Claude Code harness or K3.1 Pro.',
}

const SUBSCRIPTION_ONLY_MODEL_BLOCK: HarnessPolicyDecision = {
  allowed: false,
  reason:
    'This OpenAI model needs a ChatGPT/Codex subscription sign-in — it is not served by the plain OpenAI API key. ' +
    'Run `codex login` on the host (workspace containers inherit the host sign-in), or pick a different model.',
}

/** PAN-8474: api.openai.com has no endpoint that Claude Code speaks. */
export const CLAUDE_CODE_OPENAI_KEY_REASON =
  'Claude Code runs OpenAI models only with a ChatGPT subscription sign-in. ' +
  'Sign in under Settings → Providers → OpenAI, or use Codex, Pi, Oh My Pi or Prime Agent with your API key.'

/**
 * Check whether a (model, authMode) pair is allowed, independent of harness.
 * Use this in pickers to lock model options that the current auth setup can't reach.
 */
export function canUseModelWithAuth(
  model: string,
  authMode: AuthMode | undefined,
): HarnessPolicyDecision {
  const provider = getProviderForModel(model)
  if (provider.name === 'openai' && SUBSCRIPTION_ONLY_OPENAI_MODELS.has(model) && authMode === 'api-key') {
    return SUBSCRIPTION_ONLY_MODEL_BLOCK
  }
  const keyOnly = authMode === 'subscription' ? API_KEY_ONLY_OPENAI_MODELS.get(model) : undefined
  return keyOnly
    ? { allowed: false, reason: `OpenAI no longer serves ${keyOnly.name} with a ChatGPT sign-in (since 2026-12-02). Use ${keyOnly.successor}, or an OpenAI API key.` }
    : ALLOWED
}

/** PAN-4363: ChatGPT sign-in refuses some models below a Codex CLI version. */
function codexModelFloorDecision(
  model: string,
  authMode: AuthMode | undefined,
  context: HarnessPolicyContext | undefined,
): HarnessPolicyDecision {
  const installed = context?.codexCliVersion
  const floor = codexModelMinimumVersion(model)
  if (authMode !== 'subscription' || !installed || !floor || compareVersions(installed, floor) >= 0) {
    return ALLOWED
  }
  return {
    allowed: false,
    reason: formatCodexTooOldMessage({
      model,
      minimum: floor,
      installed,
      binaryPath: context?.codexBinaryPath,
      updateCommand: context?.codexUpdateCommand,
    }),
  }
}

/** PAN-8580: a Gemini model that the Grok CLI offers under the `grok` provider. */
export function isGrokCliGeminiModel(model: string): boolean {
  return model.startsWith('grok/') && model.includes('gemini')
}

/**
 * PAN-7431: why `harness` cannot run a Google model or a Grok CLI Gemini model
 * (PAN-8580), or null when it can and for every other model. Needs no auth mode. An unknown id returns null,
 * because getProviderForModel throws for it and the caller reports that.
 */
export function googleHarnessRefusal(harness: RuntimeName, model: string): string | null {
  // Antigravity does not serve a grok/* id, so there the text must not ask for the selected harness.
  if (isGrokCliGeminiModel(model)) return harness === 'antigravity' ? geminiNotServedReason(model) : GEMINI_ANTIGRAVITY_ONLY_REASON
  let providerName: string
  try {
    providerName = getProviderForModel(model).name
  } catch {
    return null
  }
  if (providerName !== 'google') return null
  if (!isAntigravityModel(model)) return geminiNotServedReason(model)
  return harness === 'antigravity' ? null : GEMINI_ANTIGRAVITY_ONLY_REASON
}

/** PAN-8204: why `harness` cannot run a custom gateway's model, or null when it can and for every other model. */
export function gatewayHarnessRefusal(harness: RuntimeName, model: string): string | null {
  if (!isGatewayModel(model) || getHarnessBehavior(harness).capabilities.customGateway) return null
  const able = POLICY_RUNTIME_NAMES.filter((name) => getHarnessBehavior(name).capabilities.customGateway)
  return `${getHarnessBehavior(harness).displayName} cannot use a custom OpenAI-compatible gateway. Run ${model} on ${able.join(' or ')}.`
}

/** PAN-7431: a launch of a Google model that googleHarnessRefusal refused; the message is the reason. */
export class GeminiHarnessError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'GeminiHarnessError'
  }
}

export function canUseHarness(
  harness: RuntimeName,
  model: string,
  authMode: AuthMode | undefined,
  context?: HarnessPolicyContext,
): HarnessPolicyDecision {
  const providerName = getProviderForModel(model).name;
  const googleRefusal = googleHarnessRefusal(harness, model);
  if (googleRefusal) return { allowed: false, reason: googleRefusal };
  const gatewayRefusal = gatewayHarnessRefusal(harness, model);
  if (gatewayRefusal) return { allowed: false, reason: gatewayRefusal };
  const isOpenCodeProvider = providerName === 'opencode' || providerName === 'opencode-go';
  if (harness === 'opencode' || isOpenCodeProvider) {
    return harness === 'opencode' && isOpenCodeProvider
      ? ALLOWED
      : { allowed: false, reason: 'OpenCode Go and Zen model IDs require the OpenCode harness. Select an opencode/* or opencode-go/* model.' };
  }
  const isGrokProvider = providerName === 'grok';
  if (harness === 'grok' || isGrokProvider) {
    return harness === 'grok' && isGrokProvider
      ? ALLOWED
      : { allowed: false, reason: 'Grok Build model IDs require the Grok Build harness, and the Grok Build harness runs only grok/* models. Select a grok/* model.' };
  }
  if (harness === 'antigravity') {
    return isAntigravityModel(model) ? ALLOWED : { allowed: false, reason: ANTIGRAVITY_MODEL_BLOCK_REASON };
  }
  const isMuseModel = providerName === 'meta';
  if (harness === 'muse' || isMuseModel) {
    return harness === 'muse' && isMuseModel ? ALLOWED : {
      allowed: false,
      reason: 'Muse Code supports Meta Muse models. Select a Muse model with the Muse Code harness.',
    };
  }
  // Ollama serves the Anthropic Messages API, which only claude-code speaks natively.
  if (providerName === 'ollama' && harness !== 'claude-code') {
    return {
      allowed: false,
      reason: 'Local Ollama models (ollama:<tag>) run on the claude-code harness in this release. Select claude-code.',
    };
  }
  // Model-level auth restrictions apply to every harness.
  const modelAuth = canUseModelWithAuth(model, authMode)
  if (!modelAuth.allowed) return modelAuth

  // kimi-code/* ids live only in the native kimi CLI's catalog (served by the
  // kimi-code and acp harnesses, both of which spawn the kimi binary). Bare
  // Kimi ids translate INTO that catalog, never back — so any other harness
  // handed a kimi-code/* id would pass the literal string to a provider
  // endpoint that does not know it. Fail loud instead (2026-08-02 id-space
  // correctness, companion to the picker's harness-labeled rows).
  if (model.startsWith('kimi-code/') && harness !== 'kimi-code' && harness !== 'acp') {
    return KIMI_NATIVE_ID_FOREIGN_HARNESS_BLOCK
  }

  if (harness === 'claude-code') {
    return providerName === 'openai' && authMode === 'api-key'
      ? { allowed: false, reason: CLAUDE_CODE_OPENAI_KEY_REASON }
      : ALLOWED
  }

  if (harness === 'codex') {
    return codexModelFloorDecision(model, authMode, context)
  }

  // The kimi binary behind kimi-code and acp serves only the models of its own list.
  if (model === 'k3.2-flash' && (harness === 'kimi-code' || harness === 'acp')) {
    return KIMI_CLI_WITHOUT_K32_FLASH_BLOCK
  }

  if (harness === 'acp') {
    return getProviderForModel(model).name === 'kimi' ? ALLOWED : ACP_KIMI_ONLY_BLOCK
  }

  if (harness === 'kimi-code') {
    return getProviderForModel(model).name === 'kimi' ? ALLOWED : KIMI_CODE_KIMI_ONLY_BLOCK
  }

  if (harness === 'ohmypi') {
    const provider = getProviderForModel(model)
    if (provider.name === 'anthropic' && authMode === 'subscription') {
      return OHMYPI_ANTHROPIC_SUBSCRIPTION_BLOCK
    }
    return ALLOWED
  }

  if (harness === 'pi') {
    if (getProviderForModel(model).name === 'anthropic' && authMode === 'subscription') {
      return PI_ANTHROPIC_SUBSCRIPTION_BLOCK
    }
    return ALLOWED
  }

  if (harness === 'prime-agent') {
    if (getProviderForModel(model).name === 'anthropic' && authMode === 'subscription') {
      return PRIME_AGENT_ANTHROPIC_SUBSCRIPTION_BLOCK
    }
    return ALLOWED
  }

  // Every RuntimeName is handled above. A harness that reaches this point has
  // no policy decision, so it is denied until one is added here.
  const unlisted: never = harness
  return {
    allowed: false,
    reason: `Harness "${String(unlisted)}" has no harness-policy decision. Add an explicit rule in src/lib/harness-policy.ts before it can run.`,
  }
}
