import { mkdir } from "node:fs/promises";

import { EFFORT_LEVELS } from "@overdeck/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import {
  ANTIGRAVITY_AUTH_REQUIRED,
  antigravityGeminiDir,
  type AntigravityAuthMethod,
  type AntigravityCredential,
} from "../antigravity-auth.js";
import {
  AcpSessionRuntime,
  layer as acpSessionRuntimeLayer,
  type AcpSessionRuntimeOptions,
  type AcpSpawnInput,
} from "./session-runtime.js";
import type { AcpTurnUsage } from "./transcript.js";

import { ANTIGRAVITY_MODEL_IDS } from "../antigravity-models.js";

export { translateAntigravityModelId as translateAntigravityAcpModelId } from "../antigravity-models.js";

export interface AntigravityAcpRuntimeInput extends Omit<AcpSessionRuntimeOptions, "authMethodId" | "spawn"> {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly binaryPath?: string;
  readonly environment?: NodeJS.ProcessEnv;
  /** Resolved by the ACP host's main() before the runtime is built (PAN-5587 D5); required at run time. */
  readonly credential?: AntigravityCredential;
  /** The isolated --gemini-dir; defaults to `<OVERDECK_HOME>/antigravity` (D6). */
  readonly geminiDir?: string;
}

/** The ACP config option `agy` exposes for reasoning effort (category thought_level). */
export const ANTIGRAVITY_EFFORT_CONFIG_ID = "thought_level";

/** Credential env vars the agy child must only ever get from the resolved credential. */
const INHERITED_CREDENTIAL_ENV = ["GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"] as const;

/**
 * `agy acp` is Antigravity's persistent ACP agent. `--gemini-dir` isolates it from
 * the operator's ~/.gemini (Gemini CLI OAuth credentials, `selectedType: oauth-personal`,
 * agy MCP servers, hooks and skills), so it can only use the credential Overdeck hands it.
 * The isolation also holds in Google sign-in mode: agy keeps the sign-in in the OS keyring,
 * shared by every --gemini-dir, so no sign-in file is copied in (PAN-6434 finding 5). On Linux
 * without a keyring it is a file in this folder, where `agySignInCommand` lets agy write it (PAN-8321).
 * Tool calls arrive as `session/request_permission`, so no skip-permissions flag is passed.
 */
export function buildAntigravityAcpSpawnInput(
  settings: { readonly binaryPath?: string; readonly geminiDir?: string } | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
  credential?: AntigravityCredential,
): AcpSpawnInput {
  const env = { ...(environment ?? process.env) };
  for (const name of INHERITED_CREDENTIAL_ENV) delete env[name];
  Object.assign(env, credential?.env ?? {});
  return {
    command: settings?.binaryPath || "agy",
    args: ["acp", "--gemini-dir", settings?.geminiDir ?? antigravityGeminiDir()],
    cwd,
    env,
  };
}

/** agy's ACP auth method id for each Overdeck method (PAN-6434 D1). */
const ACP_AUTH_METHOD_IDS: Readonly<Record<AntigravityAuthMethod, string>> = {
  "google-sign-in": "oauth-personal",
  "gemini-api-key": "gemini-api-key",
  "agent-platform": "agent-platform",
};

/**
 * Select the credential's auth method, and only when agy advertises it. Returns the ACP id
 * for the resolved method only; `google-sign-in` maps to agy's `oauth-personal`, chosen only
 * after `agy login --status` succeeded (PAN-6434 D4). Never `oauth-business`, `terminal-login`
 * or `--login`.
 */
export function resolveAntigravityAuthMethodId(
  result: EffectAcpSchema.InitializeResponse,
  method: AntigravityAuthMethod,
): string {
  const id = ACP_AUTH_METHOD_IDS[method];
  const offered = id !== undefined && (result.authMethods ?? []).some((candidate) => candidate.id === id);
  if (!offered) throw new Error(`Antigravity CLI does not offer ${method} auth. ${ANTIGRAVITY_AUTH_REQUIRED}`);
  return id;
}

/**
 * Map an Overdeck effort level onto the thought levels the current model offers
 * (PAN-5587 D11): the requested level if offered; else the highest offered level
 * ranked below it; else the lowest offered level.
 */
export function clampAntigravityThoughtLevel(effort: string, offered: readonly string[]): string {
  const rank = (level: string): number => (EFFORT_LEVELS as readonly string[]).indexOf(level);
  const levels = offered.filter((level) => rank(level) >= 0).sort((a, b) => rank(a) - rank(b));
  if (levels.length === 0) throw new Error("Antigravity offered no thought levels.");
  if (levels.includes(effort)) return effort;
  const requested = rank(effort);
  const below = levels.filter((level) => rank(level) < requested);
  return below.length > 0 ? below[below.length - 1]! : levels[0]!;
}

const ANTIGRAVITY_METHOD_LABELS: Readonly<Record<AntigravityAuthMethod, string>> = {
  "google-sign-in": "Google sign-in",
  "gemini-api-key": "the Gemini API key",
  "agent-platform": "Agent Platform",
};

/**
 * The `model` config option's offered values, flattening grouped options whose entries hold
 * their own `options` array; `null` when there is no `model` option, which skips the D6 check.
 */
export function antigravityOfferedModels(options: ReadonlyArray<EffectAcpSchema.SessionConfigOption>): readonly string[] | null {
  const modelOption = options.find((option) => option.id === "model");
  if (!modelOption || modelOption.type !== "select") return null;
  const values: string[] = [];
  for (const entry of modelOption.options) {
    if ("options" in entry) {
      for (const nested of entry.options) values.push(nested.value);
    } else {
      values.push(entry.value);
    }
  }
  return values;
}

/** agy values with an Overdeck id (ANTIGRAVITY_MODEL_IDS' values): the ones the operator can actually pick. */
const SELECTABLE_ANTIGRAVITY_VALUES = new Set(Object.values(ANTIGRAVITY_MODEL_IDS));

/**
 * D6: the launch-time error for a model agy does not offer under the launch credential's
 * method. Lists only the offered values with an Overdeck id (never agy's orchestrator ids,
 * which Non-goal 3 gives no Overdeck id and the operator cannot select).
 */
export function antigravityModelNotServedMessage(model: string, method: AntigravityAuthMethod, offered: readonly string[]): string {
  const selectable = offered.filter((value) => SELECTABLE_ANTIGRAVITY_VALUES.has(value));
  return `Antigravity does not serve "${model}" with ${ANTIGRAVITY_METHOD_LABELS[method]}. It serves: ${selectable.join(", ")}. Choose another "— Antigravity" model, or change Settings → Providers → Google → Antigravity credential.`;
}

/**
 * D6: `setModel` that checks the current `model` config option before calling through, so a
 * model agy does not offer under `method` fails before `set_config_option` with
 * `antigravityModelNotServedMessage` instead of agy's own "Invalid value". Extracted from
 * `makeAntigravityAcpRuntime` so it can be exercised against a runtime fake in tests.
 */
/**
 * D6: a model agy does not offer under the current credential. Its own class, not a plain
 * Error, so the host's `isAuthenticationFailure` check (which the D6 text's "credential"
 * word would otherwise match) can let it through unmasked instead of overwriting it with
 * `ANTIGRAVITY_AUTH_REQUIRED`.
 */
export class AntigravityModelNotServedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AntigravityModelNotServedError";
  }
}

export function antigravityCheckedSetModel(
  runtime: Pick<AcpSessionRuntime["Service"], "getConfigOptions" | "setModel">,
  method: AntigravityAuthMethod,
): (model: string) => Effect.Effect<void, EffectAcpErrors.AcpError> {
  return (model) => runtime.getConfigOptions.pipe(
    Effect.flatMap((options) => {
      const offered = antigravityOfferedModels(options);
      return offered && !offered.includes(model)
        ? Effect.die(new AntigravityModelNotServedError(antigravityModelNotServedMessage(model, method, offered)))
        : runtime.setModel(model);
    }),
  );
}

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * agy reports ACP-standard turn usage on the `session/prompt` result (PAN-5587 D12).
 * `inputTokens` already excludes cache reads and `outputTokens` already includes
 * thought tokens. agy reports no model id and no cost, so the model is the Overdeck
 * id the host launched with, and pricing happens at reconcile time.
 */
export function extractAntigravityTurnUsage(
  response: EffectAcpSchema.PromptResponse,
  model: string,
): AcpTurnUsage | undefined {
  const raw = (response.usage ?? undefined) as Record<string, unknown> | undefined;
  if (!raw) return undefined;
  const input = finiteNumber(raw.inputTokens);
  const output = finiteNumber(raw.outputTokens);
  if (input === undefined || output === undefined) return undefined;
  const reasoning = finiteNumber(raw.thoughtTokens);
  return {
    model,
    source: "antigravity",
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: finiteNumber(raw.cachedReadTokens) ?? 0,
    cacheWriteTokens: finiteNumber(raw.cachedWriteTokens) ?? 0,
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

export const makeAntigravityAcpRuntime = (
  input: AntigravityAcpRuntimeInput,
): Effect.Effect<AcpSessionRuntime["Service"], EffectAcpErrors.AcpError, SecureRandom.SecureRandom | Scope.Scope> =>
  Effect.gen(function* () {
    const { childProcessSpawner, binaryPath, environment, credential, geminiDir: requestedGeminiDir, ...runtimeOptions } = input;
    // The factory never resolves credentials itself (D5).
    if (!credential) return yield* Effect.die(new Error(ANTIGRAVITY_AUTH_REQUIRED));
    const geminiDir = requestedGeminiDir ?? antigravityGeminiDir();
    yield* Effect.promise(() => mkdir(geminiDir, { recursive: true, mode: 0o700 }));
    const context = yield* Layer.build(
      acpSessionRuntimeLayer({
        ...runtimeOptions,
        spawn: buildAntigravityAcpSpawnInput({ binaryPath, geminiDir }, input.cwd, environment, credential),
        authMethodId: (result) => resolveAntigravityAuthMethodId(result, credential.method),
      }).pipe(Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner))),
    );
    const runtime = yield* Effect.service(AcpSessionRuntime).pipe(Effect.provide(context));
    return { ...runtime, setModel: antigravityCheckedSetModel(runtime, credential.method) };
  });
