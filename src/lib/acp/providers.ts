import type * as EffectAcpSchema from "effect-acp/schema";

import {
  buildOpenCodeAcpSpawnInput,
  makeOpenCodeAcpRuntime,
  resolveOpenCodeAuthMethodId,
  translateOpenCodeAcpModelId,
} from "./opencode.js";

import {
  buildGrokAcpSpawnInput,
  extractGrokTurnUsage,
  GROK_EFFORT_CONFIG_ID,
  makeGrokAcpRuntime,
  resolveGrokAuthMethodId,
  translateGrokAcpModelId,
} from "./grok.js";

import {
  buildKimiAcpSpawnInput,
  makeKimiAcpRuntime,
  resolveKimiAuthMethodId,
  translateKimiAcpModelId,
} from "./kimi.js";
import {
  ANTIGRAVITY_EFFORT_CONFIG_ID,
  AntigravityModelNotServedError,
  buildAntigravityAcpSpawnInput,
  clampAntigravityThoughtLevel,
  extractAntigravityTurnUsage,
  makeAntigravityAcpRuntime,
  resolveAntigravityAuthMethodId,
  translateAntigravityAcpModelId,
} from "./antigravity.js";
export { AntigravityModelNotServedError };
import { resolveAntigravityCredential, writeAntigravityLaunchCredential, type AntigravityCredential } from "../antigravity-auth.js";
import type { AcpTurnUsage } from "./transcript.js";
import { GROK_BUILD_MODELS } from "../model-ids.js";
import { nearestOfferedEffort } from "./runtime-model.js";

const openCodeSupport = {
  buildSpawnInput: buildOpenCodeAcpSpawnInput,
  resolveAuthMethodId: resolveOpenCodeAuthMethodId,
  makeRuntime: makeOpenCodeAcpRuntime,
  translateModelId: translateOpenCodeAcpModelId,
};

const ACP_PROVIDER_SUPPORT = {
  opencode: openCodeSupport,
  "opencode-go": openCodeSupport,
  kimi: {
    buildSpawnInput: buildKimiAcpSpawnInput,
    resolveAuthMethodId: resolveKimiAuthMethodId,
    makeRuntime: makeKimiAcpRuntime,
    translateModelId: translateKimiAcpModelId,
  },
  grok: {
    buildSpawnInput: buildGrokAcpSpawnInput,
    resolveAuthMethodId: resolveGrokAuthMethodId,
    makeRuntime: makeGrokAcpRuntime,
    translateModelId: translateGrokAcpModelId,
    effortConfigId: GROK_EFFORT_CONFIG_ID,
    // PAN-8565: a model only the CLI knows may have none. Overdeck's own Grok models must have one.
    effortOptionOptional: (model: string) => !(GROK_BUILD_MODELS as readonly string[]).includes(model),
    // PAN-8565: models differ (Grok 4.5 stops at high, Grok 5 has max and no xhigh).
    resolveEffortValue: (effort: string, offered: readonly string[]) => nearestOfferedEffort(effort, offered) ?? effort,
    harness: "grok",
    extractTurnUsage: extractGrokTurnUsage,
    displayName: "Grok Build",
  },
  antigravity: {
    buildSpawnInput: buildAntigravityAcpSpawnInput,
    // Table default; the runtime factory selects the resolved credential's method.
    resolveAuthMethodId: (result: EffectAcpSchema.InitializeResponse) => resolveAntigravityAuthMethodId(result, "gemini-api-key"),
    makeRuntime: makeAntigravityAcpRuntime,
    translateModelId: translateAntigravityAcpModelId,
    effortConfigId: ANTIGRAVITY_EFFORT_CONFIG_ID,
    resolveEffortValue: clampAntigravityThoughtLevel,
    harness: "antigravity",
    extractTurnUsage: extractAntigravityTurnUsage,
    displayName: "Antigravity",
    resolveCredential: async ({ binaryPath, agentId }: { binaryPath?: string; agentId?: string }) => {
      const credential = await resolveAntigravityCredential({ binaryPath });
      if (agentId) await writeAntigravityLaunchCredential(agentId, credential);
      return credential;
    },
  },
} as const;

/** Optional per-provider settings any ACP_PROVIDER_SUPPORT entry may carry. */
interface AcpProviderSupportOptions {
  /** ACP config option the host sets to the resolved effort right after the model. */
  readonly effortConfigId?: string;
  /** True for a model that may have no effort option: a launch on it then drops the requested level. */
  readonly effortOptionOptional?: (model: string) => boolean;
  /** Harness recorded in the session index; absent means "acp". */
  readonly harness?: "acp" | "opencode" | "grok" | "antigravity";
  /**
   * Turn usage and cost from a `session/prompt` result, copied to the turn_completed
   * transcript entry. `model` is the Overdeck model id the host launched with.
   */
  readonly extractTurnUsage?: (response: EffectAcpSchema.PromptResponse, model: string) => AcpTurnUsage | undefined;
  /** Map the requested effort onto the values the effort config option currently offers. */
  readonly resolveEffortValue?: (effort: string, offered: readonly string[]) => string;
  /** Operator-facing agent name used in host error messages. */
  readonly displayName?: string;
  /** Resolve the agent's credential in the host before the runtime is built (PAN-5587 D5). */
  readonly resolveCredential?: (input: { binaryPath?: string; agentId?: string }) => Promise<AntigravityCredential>;
}

export type AcpProviderName = keyof typeof ACP_PROVIDER_SUPPORT;
export type AcpProviderSupport = (typeof ACP_PROVIDER_SUPPORT)[AcpProviderName] & AcpProviderSupportOptions;

/**
 * Translate an Overdeck model id to the ACP agent's model config value for
 * the given provider. Providers without a translation (and unknown providers)
 * pass the id through unchanged.
 */
export function resolveAcpModelId(provider: string, modelId: string): string {
  if (provider in ACP_PROVIDER_SUPPORT) {
    return ACP_PROVIDER_SUPPORT[provider as AcpProviderName].translateModelId(modelId);
  }
  return modelId;
}

export function resolveAcpProviderSupport(provider: string): AcpProviderSupport {
  if (provider in ACP_PROVIDER_SUPPORT) {
    return ACP_PROVIDER_SUPPORT[provider as AcpProviderName];
  }

  const supportedProviders = Object.keys(ACP_PROVIDER_SUPPORT).join(", ");
  throw new Error(
    `Unknown ACP provider "${provider}". Supported providers: ${supportedProviders}.`,
  );
}
