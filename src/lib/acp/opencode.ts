import { randomBytes } from "node:crypto";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import { openCodeMajor, probeOpenCodeCli } from "./opencode-probe.js";
import {
  createOpenCodeServerPassword,
  openCodeServerEnv,
  removeOpenCodeServerPassword,
  reserveOpenCodePort,
  type OpenCodeServerAccess,
} from "./opencode-server-auth.js";
import {
  AcpSessionRuntime,
  layer as acpSessionRuntimeLayer,
  type AcpSessionRuntimeOptions,
  type AcpSpawnInput,
} from "./session-runtime.js";

/** How this launch starts `opencode acp`: 1.x with a control server, 2.x over stdio alone (PAN-7028). */
export type OpenCodeLaunch =
  | { readonly mode: "control-server"; readonly version: string; readonly server: OpenCodeServerAccess }
  | { readonly mode: "stdio"; readonly version: string };

export interface OpenCodeAcpRuntimeInput extends Omit<AcpSessionRuntimeOptions, "authMethodId" | "spawn"> {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly binaryPath?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly openCodeLaunch?: OpenCodeLaunch;
}

/** Read by 1.x only; 2.x has no such variable and sends these requests over ACP. */
export const OPENCODE_PRE_ALLOWED_PERMISSION = JSON.stringify({
  external_directory: "allow",
  doom_loop: "allow",
  read: { "*.env": "allow", "*.env.*": "allow" },
});

/** Checks the binary's version and sets up what that version needs for one launch. */
export async function prepareOpenCodeLaunch(input: {
  readonly binaryPath: string;
  readonly agentId: string;
  readonly overdeckHome: string;
}): Promise<OpenCodeLaunch> {
  const { version, mode } = await probeOpenCodeCli(input.binaryPath, { overdeckHome: input.overdeckHome });
  if (mode === "stdio") {
    // An earlier launch of this agent on 1.x may have left one; it opens nothing now.
    await removeOpenCodeServerPassword(input.overdeckHome, input.agentId);
    return { mode, version };
  }
  return {
    mode,
    version,
    server: {
      port: await reserveOpenCodePort(),
      password: await createOpenCodeServerPassword(input.overdeckHome, input.agentId),
    },
  };
}

export function buildOpenCodeAcpSpawnInput(
  settings: { readonly binaryPath?: string } | null | undefined,
  cwd: string,
  launch: OpenCodeLaunch,
  environment?: NodeJS.ProcessEnv,
): AcpSpawnInput {
  const command = settings?.binaryPath || "opencode";
  if (launch.mode === "stdio") {
    return {
      command,
      args: ["acp"],
      cwd,
      // 2.x makes its own password for its private server and drops this one. It is set, and
      // recorded nowhere, so that a 1.x binary behind a stale probe is never an open server.
      env: { ...environment, ...openCodeServerEnv(randomBytes(32).toString("hex")) },
    };
  }
  return {
    command,
    args: ["acp", "--hostname", "127.0.0.1", "--port", String(launch.server.port)],
    cwd,
    env: {
      ...environment,
      ...openCodeServerEnv(launch.server.password),
      OPENCODE_PERMISSION: OPENCODE_PRE_ALLOWED_PERMISSION,
    },
  };
}

/** Refuses a running OpenCode of another major version than the one this launch was set up for. */
export function assertLaunchedOpenCodeVersion(result: EffectAcpSchema.InitializeResponse, launch: OpenCodeLaunch): void {
  const running = result.agentInfo?.version;
  if (running && openCodeMajor(running) !== openCodeMajor(launch.version)) {
    throw new Error(
      `OpenCode changed from ${launch.version} to ${running} since Overdeck last checked it. Start the conversation again.`,
    );
  }
}

export interface OpenCodeRetry {
  readonly attempt: number;
  readonly message: string;
}

/**
 * The provider retry a 2.x `session_info_update` reports in `_meta["opencode/retry"]`:
 * null when OpenCode cleared it, undefined when the update is about something else.
 */
export function openCodeRetryFromUpdate(
  update: EffectAcpSchema.SessionNotification["update"],
): OpenCodeRetry | null | undefined {
  if (update.sessionUpdate !== "session_info_update") return undefined;
  const retry = update._meta?.["opencode/retry"];
  if (retry === undefined || retry === null) return retry;
  const { attempt, error } = retry as { attempt?: unknown; error?: { message?: unknown } | null };
  return {
    attempt: typeof attempt === "number" ? attempt : 0,
    message: typeof error?.message === "string" ? error.message : "unknown provider error",
  };
}

/** OpenCode 1.18.29 reads credentials saved by `opencode auth login`. */
export function resolveOpenCodeAuthMethodId(result: EffectAcpSchema.InitializeResponse): string {
  const method = result.authMethods?.find((candidate) => candidate.id === "opencode-login");
  if (!method) throw new Error("OpenCode did not advertise opencode-login authentication. Update OpenCode and run opencode auth login.");
  return method.id;
}

export function translateOpenCodeAcpModelId(modelId: string): string {
  if (!/^opencode(?:-go)?\/[^\s/]+$/.test(modelId)) {
    throw new Error(`Invalid OpenCode model "${modelId}". Select an opencode/* (Zen) or opencode-go/* model.`);
  }
  return modelId;
}

export const makeOpenCodeAcpRuntime = (
  input: OpenCodeAcpRuntimeInput,
): Effect.Effect<AcpSessionRuntime["Service"], EffectAcpErrors.AcpError, SecureRandom.SecureRandom | Scope.Scope> =>
  Effect.gen(function* () {
    const { childProcessSpawner, binaryPath, environment, openCodeLaunch, ...runtimeOptions } = input;
    if (openCodeLaunch === undefined) {
      throw new Error("OpenCode ACP requires a prepared launch");
    }
    const context = yield* Layer.build(
      acpSessionRuntimeLayer({
        ...runtimeOptions,
        spawn: buildOpenCodeAcpSpawnInput({ binaryPath }, input.cwd, openCodeLaunch, environment),
        authMethodId: (result) => {
          assertLaunchedOpenCodeVersion(result, openCodeLaunch);
          return resolveOpenCodeAuthMethodId(result);
        },
      }).pipe(Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner))),
    );
    return yield* Effect.service(AcpSessionRuntime).pipe(Effect.provide(context));
  });
