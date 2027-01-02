import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BRIDGE_TOKEN_HEADER } from "../../bridge-token.js";
import { INPUT_PURGE_MAX_CHARS } from "../../channels/injection-budget.js";
import {
  ACP_TURN_STALL_CHECK_INTERVAL_MS,
  AcpHost,
  DEFAULT_ACP_TURN_STALL_TIMEOUT_MS,
  OPENCODE_PERMISSION_WATCHDOG_STALE_MS,
  type AcpHostRuntime,
  acpLaunchErrorPath,
  main as acpHostMain,
  parseAcpHostArgs,
  parseTurnStallTimeoutMs,
} from "../host.js";
import { openCodeServerAuthHeaders, reserveOpenCodePort } from "../opencode-server-auth.js";
import { resolveAcpProviderSupport } from "../providers.js";
import { AntigravityModelNotServedError } from "../antigravity.js";
import { ANTIGRAVITY_AUTH_REQUIRED, AntigravityCredentialError } from "../../antigravity-auth.js";
import { parseSessionUpdateEvent } from "../runtime-model.js";
import type { AcpSessionRuntimeEvent } from "../session-runtime.js";
import { parseAcpConversationMessages } from "../../../dashboard/server/services/acp-conversation-parser.js";
import { readSessionIndex } from "../../session-history.js";
import { resolveKimiNativeEffort } from "../../kimi-effort.js";
import { EFFORT_LEVELS } from "@overdeck/contracts";

// Moved here from src/lib/acp/host.ts, which no production code called (PAN-3958 CH-8).
async function readPersistedAcpSessionId(
  overdeckHome: string,
  agentId: string,
): Promise<string | undefined> {
  try {
    return (await readFile(join(overdeckHome, "agents", agentId, "acp-session-id"), "utf-8")).trim() || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

interface StubRuntimeOptions {
  readonly sessionId?: string;
  readonly configOptions?: EffectAcpSchema.SessionConfigOption[];
  readonly configError?: Error;
  readonly assistantResponse?: string;
  readonly promptMeta?: Record<string, unknown>;
  /** Returned as the ACP-standard `usage` on the `session/prompt` result. */
  readonly promptUsage?: Record<string, unknown>;
  /** Streamed as ACP `agent_thought_chunk` updates before the assistant response. */
  readonly thoughtResponse?: ReadonlyArray<string>;
  readonly updateDuringStart?: string;
  readonly startError?: Error;
  readonly setModelError?: Error;
  readonly promptError?: Error;
  readonly promptErrorCount?: number;
  readonly promptStarted?: Deferred.Deferred<void>;
  readonly promptGate?: Deferred.Deferred<void>;
  readonly setModelStarted?: Deferred.Deferred<void>;
  readonly setModelGate?: Deferred.Deferred<void>;
}

interface StubRuntime {
  readonly runtime: AcpHostRuntime;
  readonly prompts: EffectAcpSchema.PromptRequest["prompt"][];
  readonly order: string[];
  readonly setModels: string[];
  readonly setThinking: string[];
  readonly startCalls: () => number;
  readonly requestPermission: (
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => Promise<EffectAcpSchema.RequestPermissionResponse>;
  readonly sessionUpdate: (update: EffectAcpSchema.SessionNotification["update"]) => Promise<void>;
}

async function makeStubRuntime(options: StubRuntimeOptions = {}): Promise<StubRuntime> {
  const events = await Effect.runPromise(Queue.unbounded<AcpSessionRuntimeEvent>());
  const prompts: EffectAcpSchema.PromptRequest["prompt"][] = [];
  const order: string[] = [];
  const setModels: string[] = [];
  const setThinking: string[] = [];
  let starts = 0;
  let remainingPromptErrors = options.promptErrorCount ?? (options.promptError ? Number.POSITIVE_INFINITY : 0);
  let sessionUpdateHandler:
    | Parameters<AcpHostRuntime["handleSessionUpdate"]>[0]
    | undefined;
  let permissionHandler:
    | Parameters<AcpHostRuntime["handleRequestPermission"]>[0]
    | undefined;
  const sessionId = options.sessionId ?? "acp-session-1";

  const runtime: AcpHostRuntime = {
    handleSessionUpdate: (handler) =>
      Effect.sync(() => {
        order.push("session-handler");
        sessionUpdateHandler = handler;
      }),
    handleRequestPermission: (handler) =>
      Effect.sync(() => {
        order.push("permission-handler");
        permissionHandler = handler;
      }),
    start: () =>
      Effect.gen(function* () {
        starts += 1;
        order.push("start");
        if (options.startError) return yield* Effect.fail(options.startError);
        if (options.updateDuringStart) {
          yield* sessionUpdateHandler!({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: options.updateDuringStart },
            },
          });
          yield* Queue.offer(events, {
            _tag: "ContentDelta",
            itemId: "assistant-1",
            text: options.updateDuringStart,
            rawPayload: {},
          });
        }
        return {
          sessionId,
          modes: [],
          models: [],
          mcpServers: [],
        };
      }),
    getEvents: () => Stream.fromQueue(events),
    drainEvents: Effect.gen(function* () {
      const acknowledge = yield* Deferred.make<void>();
      yield* Queue.offer(events, { _tag: "EventStreamBarrier", acknowledge });
      yield* Deferred.await(acknowledge);
    }),
    prompt: (payload) =>
      Effect.gen(function* () {
        prompts.push(payload.prompt);
        if (options.promptStarted) {
          yield* Deferred.succeed(options.promptStarted, undefined);
        }
        if (options.promptGate) {
          yield* Deferred.await(options.promptGate);
        }
        if (options.promptError && remainingPromptErrors > 0) {
          remainingPromptErrors -= 1;
          return yield* Effect.fail(options.promptError);
        }
        for (const thought of options.thoughtResponse ?? []) {
          const parsed = parseSessionUpdateEvent({
            sessionId,
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: thought },
            },
          });
          for (const event of parsed.events) yield* Queue.offer(events, event);
        }
        if (options.assistantResponse) {
          yield* Queue.offer(events, {
            _tag: "ContentDelta",
            itemId: "assistant-2",
            text: options.assistantResponse,
            rawPayload: {},
          });
        }
        return {
          stopReason: "end_turn" as const,
          ...(options.promptMeta ? { _meta: options.promptMeta } : {}),
          ...(options.promptUsage ? { usage: options.promptUsage } : {}),
        } as EffectAcpSchema.PromptResponse;
      }),
    cancel: Effect.void,
    getConfigOptions: Effect.succeed(options.configOptions ?? []),
    setConfigOption: (id, value) => Effect.gen(function* () {
      order.push(id === "thinking" ? "set-thinking" : `config:${id}:${value}`);
      if (id === "thinking") setThinking.push(String(value));
      if (options.configError) return yield* Effect.fail(options.configError);
      return { configOptions: options.configOptions ?? [] };
    }),
    setModel: (model) =>
      Effect.gen(function* () {
        order.push("set-model");
        setModels.push(model);
        if (options.setModelError) return yield* Effect.die(options.setModelError);
        if (options.setModelStarted) {
          yield* Deferred.succeed(options.setModelStarted, undefined);
        }
        if (options.setModelGate) {
          yield* Deferred.await(options.setModelGate);
        }
      }),
  };

  return {
    runtime,
    prompts,
    order,
    setModels,
    setThinking,
    startCalls: () => starts,
    requestPermission: (permissionRequest) =>
      Effect.runPromise(permissionHandler!(permissionRequest)),
    sessionUpdate: (update) => Effect.runPromise(sessionUpdateHandler!({ sessionId, update })),
  };
}

interface SocketResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

function postSocket(
  socketPath: string,
  token: string,
  body: Record<string, unknown>,
): Promise<SocketResponse> {
  return postSocketBody(socketPath, token, JSON.stringify(body));
}

function postSocketBody(
  socketPath: string,
  token: string,
  body: string,
): Promise<SocketResponse> {
  return new Promise((resolve, reject) => {
    const client = request(
      {
        socketPath,
        path: "/",
        method: "POST",
        headers: {
          "content-type": "application/json",
          [BRIDGE_TOKEN_HEADER]: token,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString("utf-8")),
          });
        });
      },
    );
    client.once("error", reject);
    client.end(body);
  });
}

function makeOutput(): { readonly writable: Writable; readonly text: () => string } {
  let output = "";
  return {
    writable: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk.toString();
        callback();
      },
    }),
    text: () => output,
  };
}

const OPENCODE_PASSWORD = randomBytes(32).toString("hex");

/**
 * Serves GET /session/status from `status`; every other URL takes the next queued response.
 * Like OpenCode 1.x with a server password, it answers 401 to a request without it (PAN-6256).
 */
function openCodeFetchMock(
  queued: Response[],
  status: () => unknown = () => ({}),
): ReturnType<typeof vi.fn> {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (new Headers(init?.headers).get("authorization") !== openCodeServerAuthHeaders(OPENCODE_PASSWORD).authorization) {
      return new Response("", { status: 401 });
    }
    if (url.endsWith("/session/status")) {
      return new Response(JSON.stringify(status()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const next = queued.shift();
    if (!next) throw new Error(`unexpected fetch ${url}`);
    return next;
  });
}

function permissionCalls(fetchMock: ReturnType<typeof vi.fn>): unknown[][] {
  return fetchMock.mock.calls.filter((call) => !String(call[0]).endsWith("/session/status"));
}

async function readTranscriptEntries(path: string): Promise<Array<Record<string, unknown>>> {
  return (await readFile(path, "utf-8")).trim().split("\n").map((line) => JSON.parse(line));
}

const hosts: AcpHost[] = [];
const tempHomes: string[] = [];
const originalOverdeckHome = process.env.OVERDECK_HOME;

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "overdeck-acp-host-"));
  tempHomes.push(home);
  return home;
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.stop()));
  await Promise.all(tempHomes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
  if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalOverdeckHome;
  vi.useRealTimers();
});

describe("AcpHost", () => {
  it("reserves a loopback TCP port for OpenCode launches", async () => {
    const port = await reserveOpenCodePort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThanOrEqual(65_535);
  });

  it("binds its socket and writes mode-0600 token and session files", async () => {
    const overdeckHome = await makeHome();
    process.env.OVERDECK_HOME = overdeckHome;
    const stub = await makeStubRuntime();
    const host = new AcpHost({
      agentId: "agent-pan-2858",
      provider: "kimi",
      workspace: process.cwd(),
      model: "kimi-k2.6",
      overdeckHome,
      runtime: stub.runtime,
    });
    hosts.push(host);

    await host.start();

    const agentDir = join(overdeckHome, "agents", "agent-pan-2858");
    const socketPath = join(overdeckHome, "sockets", "acp-agent-pan-2858.sock");
    expect((await stat(join(agentDir, "acp-token"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(agentDir, "acp-session-id"))).mode & 0o777).toBe(0o600);
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
    expect(await readPersistedAcpSessionId(overdeckHome, "agent-pan-2858")).toBe(
      "acp-session-1",
    );
    expect(readSessionIndex("agent-pan-2858")).toEqual([
      expect.objectContaining({
        sessionId: "acp-session-1",
        source: "acp-host",
        harness: "acp",
        model: "kimi-k2.6",
        path: join(agentDir, "acp-session.jsonl"),
      }),
    ]);
  });

  it("publishes readiness only after replacing stale state and binding the current socket", async () => {
    const overdeckHome = await makeHome();
    const agentId = "agent-generation-safe";
    const agentDir = join(overdeckHome, "agents", agentId);
    const socketDir = join(overdeckHome, "sockets");
    const sessionIdPath = join(agentDir, "acp-session-id");
    const socketPath = join(socketDir, `acp-${agentId}.sock`);
    await mkdir(agentDir, { recursive: true });
    await mkdir(socketDir, { recursive: true });
    await writeFile(sessionIdPath, "stale-session\n", "utf-8");
    await writeFile(socketPath, "stale-socket", "utf-8");

    const setModelStarted = await Effect.runPromise(Deferred.make<void>());
    const setModelGate = await Effect.runPromise(Deferred.make<void>());
    const stub = await makeStubRuntime({ setModelStarted, setModelGate });
    const host = new AcpHost({
      agentId,
      provider: "kimi",
      workspace: process.cwd(),
      model: "kimi-k2.6",
      overdeckHome,
      runtime: stub.runtime,
    });
    hosts.push(host);

    const starting = host.start();
    await Effect.runPromise(Deferred.await(setModelStarted));
    try {
      await expect(readFile(sessionIdPath, "utf-8")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await Effect.runPromise(Deferred.succeed(setModelGate, undefined));
    }
    await starting;

    const token = (await readFile(join(agentDir, "acp-token"), "utf-8")).trim();
    await expect(postSocket(socketPath, token, { op: "status" })).resolves.toEqual({
      status: 200,
      body: expect.objectContaining({ state: "ready", sessionId: "acp-session-1" }),
    });
    await expect(readFile(sessionIdPath, "utf-8")).resolves.toBe("acp-session-1\n");
  });

  it("translates Overdeck kimi model ids to kimi-code session-config values at setModel", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime();
    const host = new AcpHost({
      agentId: "agent-model-translate",
      provider: "kimi",
      workspace: process.cwd(),
      model: "k3[1m]",
      effort: "high",
      overdeckHome,
      runtime: stub.runtime,
    });
    hosts.push(host);

    await host.start();

    expect(stub.setModels).toEqual(["kimi-code/k3"]);
    expect(stub.setThinking).toEqual(["high"]);
    expect(stub.order.indexOf("set-model")).toBeLessThan(stub.order.indexOf("set-thinking"));
  });

  it.each(EFFORT_LEVELS)("applies requested K3 canonical %s effort on resume before accepting prompts", async (level) => {
    const native = resolveKimiNativeEffort("k3", level);
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime();
    const host = new AcpHost({
      agentId: "agent-effort",
      provider: "kimi",
      workspace: process.cwd(),
      model: "kimi-code/k3-256k",
      effort: native,
      resumeSessionId: "existing-session",
      overdeckHome,
      runtime: stub.runtime,
    });
    hosts.push(host);
    await host.start();
    expect(stub.setThinking).toEqual([native]);
  });

  it("does not send unsupported effort levels to always-thinking K2.7", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime();
    const host = new AcpHost({
      agentId: "agent-k27",
      provider: "kimi",
      workspace: process.cwd(),
      model: "kimi-code/kimi-for-coding-highspeed",
      effort: "high",
      overdeckHome,
      runtime: stub.runtime,
    });
    hosts.push(host);
    await host.start();
    expect(stub.setThinking).toEqual([]);
  });

  it("acknowledges set-effort only after Kimi accepts the change", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime();
    const changing = await Effect.runPromise(Deferred.make<void>());
    const accepted = await Effect.runPromise(Deferred.make<void>());
    const host = new AcpHost({
      agentId: "agent-live-effort",
      provider: "kimi",
      workspace: process.cwd(),
      model: "kimi-code/k3",
      effort: "high",
      overdeckHome,
      runtime: {
        ...stub.runtime,
        setConfigOption: (id, value) => Effect.gen(function* () {
          if (value === "low") {
            yield* Deferred.succeed(changing, undefined);
            yield* Deferred.await(accepted);
          }
          return yield* stub.runtime.setConfigOption(id, value);
        }),
      },
    });
    hosts.push(host);
    await host.start();
    const socketPath = join(overdeckHome, "sockets", "acp-agent-live-effort.sock");
    const token = (await readFile(join(overdeckHome, "agents", "agent-live-effort", "acp-token"), "utf-8")).trim();
    await expect(postSocket(socketPath, "wrong-token", { op: "set-effort", effort: "low" }))
      .resolves.toMatchObject({ status: 401 });
    let acknowledged = false;
    const response = postSocket(socketPath, token, { op: "set-effort", effort: "low" })
      .then((result) => { acknowledged = true; return result; });
    await Effect.runPromise(Deferred.await(changing));
    try {
      expect(acknowledged).toBe(false);
      expect(stub.setThinking).toEqual(["high"]);
    } finally {
      await Effect.runPromise(Deferred.succeed(accepted, undefined));
    }
    await expect(response).resolves.toEqual({ status: 200, body: { ok: true, effort: "low" } });
    expect(stub.setThinking).toEqual(["high", "low"]);
    await expect(host.handleOp({ op: "set-effort", effort: "xhigh" }))
      .resolves.toEqual({ status: 200, body: { ok: true, effort: "max" } });
  });

  it.each([undefined, "", "invalid", 3])("rejects invalid live effort %s", async (effort) => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime();
    const host = new AcpHost({
      agentId: "agent-invalid-effort", provider: "kimi", workspace: process.cwd(),
      model: "kimi-code/k3", effort: "high", overdeckHome, runtime: stub.runtime,
    });
    hosts.push(host);
    await host.start();
    await expect(host.handleOp({ op: "set-effort", effort })).resolves.toMatchObject({ status: 400 });
    expect(stub.setThinking).toEqual(["high"]);
  });

  it("rejects live effort changes for K2.7 without calling the provider", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime();
    const host = new AcpHost({
      agentId: "agent-fixed-effort", provider: "kimi", workspace: process.cwd(),
      model: "kimi-code/kimi-for-coding-highspeed", overdeckHome, runtime: stub.runtime,
    });
    hosts.push(host);
    await host.start();
    await expect(host.handleOp({ op: "set-effort", effort: "low" })).resolves.toMatchObject({ status: 400 });
    expect(stub.setThinking).toEqual([]);
  });

  it("returns a failed acknowledgment when Kimi rejects the live change", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime();
    const host = new AcpHost({
      agentId: "agent-rejected-effort", provider: "kimi", workspace: process.cwd(),
      model: "kimi-code/k3", effort: "high", overdeckHome,
      runtime: {
        ...stub.runtime,
        setConfigOption: (id, value) => value === "low"
          ? Effect.die(new Error("Kimi rejected thinking change"))
          : stub.runtime.setConfigOption(id, value),
      },
    });
    hosts.push(host);
    await host.start();
    await expect(host.handleOp({ op: "set-effort", effort: "low" })).resolves.toEqual({
      status: 500, body: { error: "Kimi rejected thinking change" },
    });
    expect(stub.setThinking).toEqual(["high"]);
  });

  it.each(["opencode", "opencode-go"])("sets %s effort after the chosen model", async (provider) => {
    const stub = await makeStubRuntime({ configOptions: [{
      id: "effort", name: "Thinking effort", type: "select", currentValue: "medium",
      options: [{ value: "high", name: "High" }, { value: "medium", name: "Medium" }],
    }] });
    const host = new AcpHost({ agentId: "agent-opencode-effort", provider,
      workspace: process.cwd(), model: `${provider}/kimi-k3`, effort: "high",
      overdeckHome: await makeHome(), runtime: stub.runtime });
    hosts.push(host);
    await host.start();
    expect(stub.setModels).toEqual([`${provider}/kimi-k3`]);
    expect(stub.order.slice(-2)).toEqual(["set-model", "config:effort:high"]);
    await expect(host.handleOp({ op: "set-effort", effort: "medium" })).resolves.toEqual({
      status: 200, body: { ok: true, effort: "medium" },
    });
    expect(stub.order.at(-1)).toBe("config:effort:medium");
  });

  it("rejects an explicit effort when the OpenCode model has no effort option", async () => {
    const stub = await makeStubRuntime();
    const host = new AcpHost({ agentId: "agent-opencode-effort", provider: "opencode",
      workspace: process.cwd(), model: "opencode/big-pickle", effort: "low",
      overdeckHome: await makeHome(), runtime: stub.runtime });
    hosts.push(host);
    await expect(host.start()).rejects.toThrow("does not expose an effort setting");
  });

  it.each(EFFORT_LEVELS)("sends OpenCode effort %s when the model exposes the option", async (level) => {
    const stub = await makeStubRuntime({ configOptions: [{
      id: "effort", name: "Thinking effort", type: "select", currentValue: "medium",
      options: [{ value: level, name: level }],
    }] });
    const host = new AcpHost({ agentId: "agent-opencode-effort-table", provider: "opencode",
      workspace: process.cwd(), model: "opencode/kimi-k3", effort: level,
      overdeckHome: await makeHome(), runtime: stub.runtime });
    hosts.push(host);
    await host.start();
    expect(stub.order.at(-1)).toBe(`config:effort:${level}`);
  });

  it("passes a non-canonical OpenCode variant through unchanged", async () => {
    const stub = await makeStubRuntime({ configOptions: [{
      id: "effort", name: "Thinking effort", type: "select", currentValue: "medium",
      options: [{ value: "custom-variant", name: "Custom" }],
    }] });
    const host = new AcpHost({ agentId: "agent-opencode-variant", provider: "opencode",
      workspace: process.cwd(), model: "opencode/kimi-k3", effort: "custom-variant",
      overdeckHome: await makeHome(), runtime: stub.runtime });
    hosts.push(host);
    await host.start();
    expect(stub.order.at(-1)).toBe("config:effort:custom-variant");
  });

  it("rejects starting an OpenCode host with an effort option but no effort given", async () => {
    const stub = await makeStubRuntime({ configOptions: [{
      id: "effort", name: "Thinking effort", type: "select", currentValue: "medium",
      options: [{ value: "high", name: "High" }],
    }] });
    const host = new AcpHost({ agentId: "agent-opencode-no-effort", provider: "opencode",
      workspace: process.cwd(), model: "opencode/kimi-k3",
      overdeckHome: await makeHome(), runtime: stub.runtime });
    hosts.push(host);
    await expect(host.start()).rejects.toThrow("OpenCode launch requires --effort");
  });

  it("sets Grok reasoning effort after the model and records the grok harness (PAN-5078)", async () => {
    const overdeckHome = await makeHome();
    process.env.OVERDECK_HOME = overdeckHome;
    const stub = await makeStubRuntime({ configOptions: [{
      id: "reasoning_effort", name: "Reasoning effort", type: "select", currentValue: "high",
      options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "xhigh", name: "XHigh" }],
    }] });
    const host = new AcpHost({ agentId: "agent-grok-effort", provider: "grok",
      workspace: process.cwd(), model: "grok/grok-4.6", effort: "high",
      overdeckHome, runtime: stub.runtime });
    hosts.push(host);
    await host.start();
    expect(stub.setModels).toEqual(["grok-4.6"]);
    expect(stub.order.slice(-2)).toEqual(["set-model", "config:reasoning_effort:high"]);
    expect(readSessionIndex("agent-grok-effort")).toEqual([
      expect.objectContaining({ harness: "grok", model: "grok/grok-4.6" }),
    ]);
    await expect(host.handleOp({ op: "set-effort", effort: "xhigh" })).resolves.toEqual({
      status: 200, body: { ok: true, effort: "xhigh" },
    });
    expect(stub.order.at(-1)).toBe("config:reasoning_effort:xhigh");
  });

  it.each([["grok", true], ["kimi", false]] as const)("records turn usage on turn_completed for %s: %s (PAN-5078)", async (provider, recorded) => {
    const overdeckHome = await makeHome();
    const promptMeta = { modelId: "grok-4.6", usage: { inputTokens: 1640, outputTokens: 32, cachedReadTokens: 640, cacheCreationTokens: 0, costUsdTicks: 21520000 } };
    const stub = await makeStubRuntime({ promptMeta, configOptions: [{
      id: "reasoning_effort", name: "Reasoning effort", type: "select", currentValue: "high",
      options: [{ value: "high", name: "High" }],
    }] });
    const host = new AcpHost({ agentId: `agent-usage-${provider}`, provider,
      workspace: process.cwd(), model: provider === "grok" ? "grok/grok-4.6" : "kimi-k2.6", effort: "high",
      overdeckHome, runtime: stub.runtime });
    hosts.push(host);
    await host.start();
    await host.handleOp({ op: "message", content: "hello" });
    await host.waitForIdle();

    const entries = await readTranscriptEntries(join(overdeckHome, "agents", `agent-usage-${provider}`, "acp-session.jsonl"));
    const completed = entries.find((entry) => entry.event === "turn_completed");
    if (recorded) {
      expect(completed?.usage).toMatchObject({ model: "grok/grok-4.6", inputTokens: 1000, outputTokens: 32, cacheReadTokens: 640, cacheWriteTokens: 0 });
    } else {
      expect(completed).toBeDefined();
      expect(completed).not.toHaveProperty("usage");
    }
  });

  it("rejects a Grok launch without an effort (PAN-5078)", async () => {
    const stub = await makeStubRuntime({ configOptions: [{
      id: "reasoning_effort", name: "Reasoning effort", type: "select", currentValue: "high",
      options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "xhigh", name: "XHigh" }],
    }] });
    const host = new AcpHost({ agentId: "agent-grok-no-effort", provider: "grok",
      workspace: process.cwd(), model: "grok/grok-4.6",
      overdeckHome: await makeHome(), runtime: stub.runtime });
    hosts.push(host);
    await expect(host.start()).rejects.toThrow("Grok Build launch requires --effort.");
  });

  it("rejects a non-default Grok effort when the model has no reasoning effort option (PAN-5078)", async () => {
    const stub = await makeStubRuntime();
    const host = new AcpHost({ agentId: "agent-grok-no-option", provider: "grok",
      workspace: process.cwd(), model: "grok/grok-4.6", effort: "low",
      overdeckHome: await makeHome(), runtime: stub.runtime });
    hosts.push(host);
    await expect(host.start()).rejects.toThrow("The selected model does not expose a reasoning effort setting (low requested).");
  });

  it("drops the effort for a Grok model only the CLI knows, when it has no effort option (PAN-8565)", async () => {
    const stub = await makeStubRuntime();
    const host = new AcpHost({ agentId: "agent-grok-cli-only", provider: "grok",
      workspace: process.cwd(), model: "grok/composer-2.5", effort: "low",
      overdeckHome: await makeHome(), runtime: stub.runtime });
    hosts.push(host);
    await expect(host.start()).resolves.toBeUndefined();
    expect(stub.setModels).toEqual(["composer-2.5"]);
  });

  it("prints Grok sign-in remediation on an authentication failure (PAN-5078)", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({ startError: new Error("authentication required") });
    const output = makeOutput();
    const host = new AcpHost({ agentId: "agent-grok-auth", provider: "grok",
      workspace: process.cwd(), model: "grok/grok-4.6", effort: "high",
      overdeckHome, runtime: stub.runtime, stdout: output.writable });
    await expect(host.start()).rejects.toThrow("authentication required");
    expect(output.text()).toContain("Grok sign-in is required. Run grok login, then retry.");
    await expect(readFile(join(overdeckHome, "agents", "agent-grok-auth", "acp-launch-error"), "utf-8"))
      .resolves.toContain("grok login");
  });

  const antigravityThoughtLevels = (): EffectAcpSchema.SessionConfigOption[] => [{
    id: "thought_level", name: "Thought level", type: "select", currentValue: "high",
    options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
  }];

  it.each([[undefined], ["agy-session-1"]] as const)("sets the agy model and clamps effort onto offered thought levels (resume: %s) (PAN-5587)", async (resumeSessionId) => {
    const overdeckHome = await makeHome();
    process.env.OVERDECK_HOME = overdeckHome;
    const stub = await makeStubRuntime({ configOptions: antigravityThoughtLevels() });
    const agentId = `agent-antigravity-effort-${resumeSessionId ?? "fresh"}`;
    const host = new AcpHost({ agentId, provider: "antigravity",
      workspace: process.cwd(), model: "gemini-3.1-pro-preview", effort: "medium",
      ...(resumeSessionId ? { resumeSessionId } : {}),
      overdeckHome, runtime: stub.runtime });
    hosts.push(host);
    await host.start();
    expect(stub.setModels).toEqual(["gemini-3.1-pro"]);
    expect(stub.order.slice(-2)).toEqual(["set-model", "config:thought_level:low"]);
    expect(readSessionIndex(agentId)).toEqual([
      expect.objectContaining({ harness: "antigravity", model: "gemini-3.1-pro-preview" }),
    ]);
    await expect(host.handleOp({ op: "set-effort", effort: "xhigh" })).resolves.toEqual({
      status: 200, body: { ok: true, effort: "high" },
    });
    expect(stub.order.at(-1)).toBe("config:thought_level:high");
  });

  it("records Antigravity turn usage under the launch model (PAN-5587 D12)", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({
      configOptions: antigravityThoughtLevels(),
      promptUsage: { inputTokens: 12101, outputTokens: 117, cachedReadTokens: 7739, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 19957 },
    });
    const host = new AcpHost({ agentId: "agent-antigravity-usage", provider: "antigravity",
      workspace: process.cwd(), model: "gemini-3.1-pro-preview", effort: "high",
      overdeckHome, runtime: stub.runtime });
    hosts.push(host);
    await host.start();
    await host.handleOp({ op: "message", content: "hello" });
    await host.waitForIdle();
    const entries = await readTranscriptEntries(join(overdeckHome, "agents", "agent-antigravity-usage", "acp-session.jsonl"));
    const completed = entries.find((entry) => entry.event === "turn_completed");
    expect(completed?.usage).toMatchObject({
      model: "gemini-3.1-pro-preview", source: "antigravity", inputTokens: 12101, outputTokens: 117, cacheReadTokens: 7739, cacheWriteTokens: 0,
    });
  });

  it("stamps a Google sign-in turn's usage with the antigravity:native account (PAN-6434 D10)", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({
      configOptions: antigravityThoughtLevels(),
      promptUsage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 110 },
    });
    const host = new AcpHost({ agentId: "agent-antigravity-sign-in-usage", provider: "antigravity",
      workspace: process.cwd(), model: "gemini-4-neon", effort: "high",
      overdeckHome, runtime: stub.runtime, usageAccountKey: "antigravity:native" });
    hosts.push(host);
    await host.start();
    await host.handleOp({ op: "message", content: "hello" });
    await host.waitForIdle();
    const entries = await readTranscriptEntries(join(overdeckHome, "agents", "agent-antigravity-sign-in-usage", "acp-session.jsonl"));
    const completed = entries.find((entry) => entry.event === "turn_completed");
    expect(completed?.usage).toMatchObject({ model: "gemini-4-neon", source: "antigravity", accountKey: "antigravity:native" });
  });

  it("names the provider when an Antigravity launch has no effort (PAN-5587)", async () => {
    const stub = await makeStubRuntime({ configOptions: antigravityThoughtLevels() });
    const host = new AcpHost({ agentId: "agent-antigravity-no-effort", provider: "antigravity",
      workspace: process.cwd(), model: "gemini-4-argon",
      overdeckHome: await makeHome(), runtime: stub.runtime });
    hosts.push(host);
    await expect(host.start()).rejects.toThrow("Antigravity launch requires --effort.");
  });

  it("prints the Antigravity credential remediation on an authentication failure (PAN-5587)", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({ startError: new Error("authentication required") });
    const output = makeOutput();
    const host = new AcpHost({ agentId: "agent-antigravity-auth", provider: "antigravity",
      workspace: process.cwd(), model: "gemini-4-argon", effort: "high",
      overdeckHome, runtime: stub.runtime, stdout: output.writable });
    await expect(host.start()).rejects.toThrow("authentication required");
    expect(output.text()).toContain(ANTIGRAVITY_AUTH_REQUIRED);
    await expect(readFile(acpLaunchErrorPath(overdeckHome, "agent-antigravity-auth"), "utf-8"))
      .resolves.toBe(`${ANTIGRAVITY_AUTH_REQUIRED}\n`);
  });

  it("lets the D6 not-served error through unmasked instead of the generic sign-in message (PAN-6468 D6)", async () => {
    const overdeckHome = await makeHome();
    const notServedMessage = 'Antigravity does not serve "gemini-4-argon" with Google sign-in. '
      + "It serves: gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen. "
      + 'Choose another "— Antigravity" model, or change Settings → Providers → Google → Antigravity credential.';
    const stub = await makeStubRuntime({ setModelError: new AntigravityModelNotServedError(notServedMessage) });
    const output = makeOutput();
    const host = new AcpHost({ agentId: "agent-antigravity-not-served", provider: "antigravity",
      workspace: process.cwd(), model: "gemini-4-argon", effort: "high",
      overdeckHome, runtime: stub.runtime, stdout: output.writable });
    await expect(host.start()).rejects.toThrow(notServedMessage);
    expect(output.text()).toContain('Antigravity does not serve "gemini-4-argon"');
    expect(output.text()).not.toContain(ANTIGRAVITY_AUTH_REQUIRED);
    await expect(readFile(acpLaunchErrorPath(overdeckHome, "agent-antigravity-not-served"), "utf-8"))
      .resolves.toBe(`${notServedMessage}\n`);
  });

  it("writes acp-launch-error and never builds the runtime when the credential fails (PAN-5587 FR-13)", async () => {
    const overdeckHome = await makeHome();
    process.env.OVERDECK_HOME = overdeckHome;
    const support = resolveAcpProviderSupport("antigravity");
    const resolveCredential = vi.spyOn(support, "resolveCredential")
      .mockRejectedValue(new AntigravityCredentialError(ANTIGRAVITY_AUTH_REQUIRED));
    const makeRuntime = vi.spyOn(support, "makeRuntime");
    try {
      await expect(acpHostMain([
        "--agent", "agent-antigravity-precheck", "--provider", "antigravity",
        "--workspace", process.cwd(), "--binary-path", "/tools/agy",
        "--model", "gemini-4-argon", "--effort", "high",
      ])).rejects.toThrow(ANTIGRAVITY_AUTH_REQUIRED);
      await expect(readFile(acpLaunchErrorPath(overdeckHome, "agent-antigravity-precheck"), "utf-8"))
        .resolves.toBe(`${ANTIGRAVITY_AUTH_REQUIRED}\n`);
      // The host's agy binary is the one the sign-in status check runs (PAN-6434 D7).
      expect(resolveCredential).toHaveBeenCalledWith({ binaryPath: "/tools/agy", agentId: "agent-antigravity-precheck" });
      expect(makeRuntime).not.toHaveBeenCalled();
    } finally {
      resolveCredential.mockRestore();
      makeRuntime.mockRestore();
    }
  });

  it("authenticates delivery, forwards prompts, and records both sides of the turn", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({ assistantResponse: "hello from kimi" });
    const output = makeOutput();
    const host = new AcpHost({
      agentId: "agent-delivery",
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
      stdout: output.writable,
    });
    hosts.push(host);
    await host.start();

    const agentDir = join(overdeckHome, "agents", "agent-delivery");
    const socketPath = join(overdeckHome, "sockets", "acp-agent-delivery.sock");
    const token = (await readFile(join(agentDir, "acp-token"), "utf-8")).trim();
    const unauthorized = await postSocket(socketPath, "wrong-token", {
      op: "message",
      content: "do not forward",
    });
    expect(unauthorized.status).toBe(401);
    expect(stub.prompts).toEqual([]);

    const accepted = await postSocket(socketPath, token, {
      op: "message",
      content: "hello agent",
    });
    expect(accepted).toEqual({ status: 202, body: { accepted: true, promptId: expect.any(String) } });
    await host.waitForIdle();

    expect(stub.prompts).toEqual([[{ type: "text", text: "hello agent" }]]);
    const transcript = (await readFile(join(agentDir, "acp-session.jsonl"), "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(transcript).toEqual([
      expect.objectContaining({
        role: "system",
        content: "hello agent",
        sessionId: "acp-session-1",
        source: "orchestrator",
        event: "prompt_queued",
      }),
      expect.objectContaining({
        role: "user",
        content: "hello agent",
        sessionId: "acp-session-1",
        source: "orchestrator",
      }),
      expect.objectContaining({
        role: "assistant",
        content: "hello from kimi",
        sessionId: "acp-session-1",
        source: "agent",
      }),
      expect.objectContaining({
        role: "system",
        content: "",
        sessionId: "acp-session-1",
        source: "agent",
        event: "turn_completed",
        stopReason: "end_turn",
      }),
    ]);
    expect(output.text()).toContain("[user] hello agent");
    expect(output.text()).toContain("[assistant] hello from kimi");
  });

  it("records ACP agent thoughts as a thought role that the feed renders as a thinking row", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({
      thoughtResponse: ["Weighing the ", "two options"],
      assistantResponse: "Option B",
    });
    const output = makeOutput();
    const host = new AcpHost({
      agentId: "agent-thoughts",
      provider: "opencode",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
      stdout: output.writable,
    });
    hosts.push(host);
    await host.start();

    const agentDir = join(overdeckHome, "agents", "agent-thoughts");
    const socketPath = join(overdeckHome, "sockets", "acp-agent-thoughts.sock");
    const token = (await readFile(join(agentDir, "acp-token"), "utf-8")).trim();
    await postSocket(socketPath, token, { op: "message", content: "pick one" });
    await host.waitForIdle();

    const transcriptPath = join(agentDir, "acp-session.jsonl");
    const transcript = (await readFile(transcriptPath, "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(transcript.filter((entry) => entry.role === "thought")).toEqual([
      expect.objectContaining({ content: "Weighing the ", sessionId: "acp-session-1", source: "agent" }),
      expect.objectContaining({ content: "two options", sessionId: "acp-session-1", source: "agent" }),
    ]);
    expect(output.text()).toContain("[thinking] Weighing the ");

    const parsed = await parseAcpConversationMessages(transcriptPath);
    expect(parsed.workLog).toEqual([
      expect.objectContaining({ label: "thinking", tone: "thinking", detail: "Weighing the two options" }),
    ]);
    expect(parsed.messages.find((message) => message.role === "assistant")?.text).toBe("Option B");
  });

  it("injects materialized Overdeck context into the first fresh prompt only", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime();
    const host = new AcpHost({
      agentId: "agent-context",
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      context: "ACP guardrail: never bypass review.",
      runtime: stub.runtime,
    });
    hosts.push(host);
    await host.start();

    const agentDir = join(overdeckHome, "agents", "agent-context");
    const socketPath = join(overdeckHome, "sockets", "acp-agent-context.sock");
    const token = (await readFile(join(agentDir, "acp-token"), "utf-8")).trim();
    await postSocket(socketPath, token, { op: "message", content: "first" });
    await postSocket(socketPath, token, { op: "message", content: "second" });
    await host.waitForIdle();

    expect(stub.prompts).toEqual([
      [{
        type: "text",
        text: "<overdeck-context>\nACP guardrail: never bypass review.\n</overdeck-context>\n\nfirst",
      }],
      [{ type: "text", text: "second" }],
    ]);
  });

  it("retries Overdeck context when the first fresh prompt fails", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({
      promptError: new Error("first prompt failed"),
      promptErrorCount: 1,
    });
    const host = new AcpHost({
      agentId: "agent-context-retry",
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      context: "ACP guardrail: preserve context on retry.",
      runtime: stub.runtime,
    });
    hosts.push(host);
    await host.start();

    const agentDir = join(overdeckHome, "agents", "agent-context-retry");
    const socketPath = join(overdeckHome, "sockets", "acp-agent-context-retry.sock");
    const token = (await readFile(join(agentDir, "acp-token"), "utf-8")).trim();
    await postSocket(socketPath, token, { op: "message", content: "first" });
    await host.waitForIdle();
    await postSocket(socketPath, token, { op: "message", content: "retry" });
    await host.waitForIdle();

    expect(stub.prompts).toEqual([
      [{
        type: "text",
        text: "<overdeck-context>\nACP guardrail: preserve context on retry.\n</overdeck-context>\n\nfirst",
      }],
      [{
        type: "text",
        text: "<overdeck-context>\nACP guardrail: preserve context on retry.\n</overdeck-context>\n\nretry",
      }],
    ]);
  });

  it("rejects authenticated request bodies above the delivery limit", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime();
    const host = new AcpHost({
      agentId: "agent-request-limit",
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
    });
    hosts.push(host);
    await host.start();

    const agentDir = join(overdeckHome, "agents", "agent-request-limit");
    const socketPath = join(overdeckHome, "sockets", "acp-agent-request-limit.sock");
    const token = (await readFile(join(agentDir, "acp-token"), "utf-8")).trim();

    await expect(
      postSocketBody(socketPath, token, "x".repeat(INPUT_PURGE_MAX_CHARS + 1)),
    ).resolves.toEqual({
      status: 413,
      body: { error: "request body too large" },
    });
    expect(stub.prompts).toEqual([]);
  });

  it("acknowledges queue acceptance before session/prompt completes", async () => {
    const overdeckHome = await makeHome();
    const promptStarted = await Effect.runPromise(Deferred.make<void>());
    const promptGate = await Effect.runPromise(Deferred.make<void>());
    const stub = await makeStubRuntime({ promptStarted, promptGate });
    const host = new AcpHost({
      agentId: "agent-prompt-pending",
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
    });
    hosts.push(host);
    await host.start();

    const agentDir = join(overdeckHome, "agents", "agent-prompt-pending");
    const socketPath = join(overdeckHome, "sockets", "acp-agent-prompt-pending.sock");
    const token = (await readFile(join(agentDir, "acp-token"), "utf-8")).trim();
    const response = postSocket(socketPath, token, {
      op: "message",
      content: "wait for the provider",
    });

    await expect(response).resolves.toEqual({ status: 202, body: { accepted: true, promptId: expect.any(String) } });
    const afterAcceptance = await readFile(join(agentDir, "acp-session.jsonl"), "utf-8");
    expect(afterAcceptance).toContain('"content":"wait for the provider"');
    expect(afterAcceptance).toContain('"event":"prompt_queued"');
    expect(afterAcceptance).not.toContain('"event":"turn_completed"');
    await Effect.runPromise(Deferred.await(promptStarted));

    await Effect.runPromise(Deferred.succeed(promptGate, undefined));
    await host.waitForIdle();
  });

  it("answers a stuck OpenCode subagent permission after the watchdog threshold", async () => {
    const overdeckHome = await makeHome();
    const promptStarted = await Effect.runPromise(Deferred.make<void>());
    const promptGate = await Effect.runPromise(Deferred.make<void>());
    const stub = await makeStubRuntime({ promptStarted, promptGate });
    const fetchMock = openCodeFetchMock([
      new Response(JSON.stringify([{
        id: "per-stuck",
        sessionID: "subagent-session",
        permission: "external_directory",
      }]), { status: 200, headers: { "content-type": "application/json" } }),
      new Response("", { status: 200 }),
    ]);
    const host = new AcpHost({
      agentId: "agent-opencode-watchdog",
      provider: "opencode",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
      openCodeServer: { port: 43123, password: OPENCODE_PASSWORD },
      fetch: fetchMock,
    });
    hosts.push(host);
    await host.start();
    await expect(readFile(
      join(overdeckHome, "agents", "agent-opencode-watchdog", "opencode-port"),
      "utf-8",
    )).resolves.toBe("43123\n");
    vi.useFakeTimers();

    await host.handleOp({ op: "message", content: "run a task subagent" });
    await Effect.runPromise(Deferred.await(promptStarted));
    await vi.advanceTimersByTimeAsync(OPENCODE_PERMISSION_WATCHDOG_STALE_MS - 1);
    expect(permissionCalls(fetchMock)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await Effect.runPromise(Deferred.succeed(promptGate, undefined));
    await host.waitForIdle();

    expect(permissionCalls(fetchMock)).toEqual([
      ["http://127.0.0.1:43123/permission", expect.anything()],
      [
        "http://127.0.0.1:43123/permission/per-stuck/reply",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ reply: "always" }) }),
      ],
    ]);
    const transcript = await readFile(
      join(overdeckHome, "agents", "agent-opencode-watchdog", "acp-session.jsonl"),
      "utf-8",
    );
    expect(transcript).toContain('"source":"watchdog"');
    expect(transcript).toContain('"sessionId":"subagent-session"');
    const watchdog = transcript.trim().split("\n")
      .map((line) => JSON.parse(line))
      .find((entry) => entry.source === "watchdog");
    expect(JSON.parse(watchdog.content)).toMatchObject({
      type: "permission_outcome",
      outcome: "selected",
      chosenOptionId: "always",
      watchdog: true,
    });
  });

  it("keeps the OpenCode server password out of the transcript, the pane and the launch error (PAN-6256)", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({ assistantResponse: `the variable is ${OPENCODE_PASSWORD}` });
    const output = makeOutput();
    const openCodeServer = { port: 43126, password: OPENCODE_PASSWORD };
    const host = new AcpHost({
      agentId: "agent-opencode-redact",
      provider: "opencode",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
      stdout: output.writable,
      openCodeServer,
    });
    hosts.push(host);
    await host.start();
    await host.handleOp({ op: "message", content: "print your environment" });
    await host.waitForIdle();

    const transcript = await readFile(join(overdeckHome, "agents", "agent-opencode-redact", "acp-session.jsonl"), "utf-8");
    for (const text of [transcript, output.text()]) {
      expect(text).toContain("the variable is <REDACTED>");
      expect(text).not.toContain(OPENCODE_PASSWORD);
    }

    const failing = new AcpHost({
      agentId: "agent-opencode-redact-error",
      provider: "opencode",
      workspace: process.cwd(),
      overdeckHome,
      runtime: { ...stub.runtime, start: () => Effect.die(new Error(`child said ${OPENCODE_PASSWORD}`)) },
      openCodeServer,
    });
    hosts.push(failing);
    await expect(failing.start()).rejects.toThrow();
    const launchError = await readFile(acpLaunchErrorPath(overdeckHome, "agent-opencode-redact-error"), "utf-8");
    expect(launchError).toContain("child said <REDACTED>");
    expect(launchError).not.toContain(OPENCODE_PASSWORD);
  });

  it("does not run the OpenCode permission watchdog while idle or for Kimi", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn();
    for (const provider of ["opencode", "kimi"] as const) {
      const host = new AcpHost({
        agentId: `agent-watchdog-idle-${provider}`,
        provider,
        workspace: process.cwd(),
        overdeckHome: await makeHome(),
        runtime: (await makeStubRuntime()).runtime,
        openCodeServer: { port: 43123, password: OPENCODE_PASSWORD },
        fetch: fetchMock,
      });
      hosts.push(host);
      await host.start();
    }
    await vi.advanceTimersByTimeAsync(OPENCODE_PERMISSION_WATCHDOG_STALE_MS * 2);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("treats a raced OpenCode permission reply 404 as benign", async () => {
    const overdeckHome = await makeHome();
    const promptStarted = await Effect.runPromise(Deferred.make<void>());
    const promptGate = await Effect.runPromise(Deferred.make<void>());
    const stub = await makeStubRuntime({ promptStarted, promptGate });
    const fetchMock = openCodeFetchMock([
      new Response(JSON.stringify([{
        id: "per-raced",
        sessionID: "subagent-session",
      }]), { status: 200, headers: { "content-type": "application/json" } }),
      new Response("", { status: 404 }),
    ]);
    const host = new AcpHost({
      agentId: "agent-opencode-watchdog-race",
      provider: "opencode-go",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
      openCodeServer: { port: 43124, password: OPENCODE_PASSWORD },
      fetch: fetchMock,
    });
    hosts.push(host);
    await host.start();
    vi.useFakeTimers();

    await host.handleOp({ op: "message", content: "run a task subagent" });
    await Effect.runPromise(Deferred.await(promptStarted));
    await vi.advanceTimersByTimeAsync(OPENCODE_PERMISSION_WATCHDOG_STALE_MS);
    vi.useRealTimers();
    await Effect.runPromise(Deferred.succeed(promptGate, undefined));
    await host.waitForIdle();

    const transcript = await readFile(
      join(overdeckHome, "agents", "agent-opencode-watchdog-race", "acp-session.jsonl"),
      "utf-8",
    );
    expect(permissionCalls(fetchMock)).toHaveLength(2);
    expect(transcript).not.toContain('"source":"watchdog"');
    expect(transcript).not.toContain("watchdog failed");
  });

  it("records a stalled turn with OpenCode's provider retry message without cancelling it (PAN-3890)", async () => {
    const overdeckHome = await makeHome();
    const promptStarted = await Effect.runPromise(Deferred.make<void>());
    const promptGate = await Effect.runPromise(Deferred.make<void>());
    const stub = await makeStubRuntime({ promptStarted, promptGate, assistantResponse: "finally" });
    const cancel = vi.fn();
    const runtime: AcpHostRuntime = { ...stub.runtime, cancel: Effect.sync(cancel) };
    const retryMessage = "Rate limit exceeded. Please try again later.";
    let sessionStatus: unknown = { "acp-session-1": { type: "busy" } };
    const fetchMock = openCodeFetchMock([], () => sessionStatus);
    const output = makeOutput();
    const host = new AcpHost({
      agentId: "agent-opencode-stall",
      provider: "opencode",
      workspace: process.cwd(),
      overdeckHome,
      runtime,
      stdout: output.writable,
      openCodeServer: { port: 43125, password: OPENCODE_PASSWORD },
      fetch: fetchMock,
    });
    hosts.push(host);
    await host.start();
    vi.useFakeTimers();

    await host.handleOp({ op: "message", content: "hello muse" });
    await Effect.runPromise(Deferred.await(promptStarted));
    await vi.advanceTimersByTimeAsync(ACP_TURN_STALL_CHECK_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:43125/session/status", expect.anything());
    const transcriptPath = join(overdeckHome, "agents", "agent-opencode-stall", "acp-session.jsonl");
    expect(await readFile(transcriptPath, "utf-8")).not.toContain("prompt_stalled");

    sessionStatus = {
      "acp-session-1": { type: "retry", attempt: 4, message: retryMessage, next: Date.now() + 8_000 },
    };
    await vi.advanceTimersByTimeAsync(ACP_TURN_STALL_CHECK_INTERVAL_MS * 3);
    vi.useRealTimers();
    await Effect.runPromise(Deferred.succeed(promptGate, undefined));
    await host.waitForIdle();

    const entries = await readTranscriptEntries(transcriptPath);
    const stalled = entries.filter((entry) => entry.event === "prompt_stalled");
    expect(stalled).toHaveLength(1);
    expect(stalled[0]).toMatchObject({
      role: "system",
      source: "watchdog",
      promptId: entries.find((entry) => entry.event === "prompt_queued")?.promptId,
      content: `opencode is retrying the turn (attempt 4): ${retryMessage}`,
    });
    expect(output.text()).toContain(`[error] opencode is retrying the turn (attempt 4): ${retryMessage}`);
    expect(cancel).not.toHaveBeenCalled();
    expect(entries.at(-1)).toMatchObject({ event: "turn_completed", stopReason: "end_turn" });
  });

  it("records a stalled turn from the retry OpenCode 2.x reports over ACP (PAN-7028)", async () => {
    const overdeckHome = await makeHome();
    const promptStarted = await Effect.runPromise(Deferred.make<void>());
    const promptGate = await Effect.runPromise(Deferred.make<void>());
    const stub = await makeStubRuntime({ promptStarted, promptGate });
    const fetchMock = vi.fn();
    const host = new AcpHost({
      agentId: "agent-opencode2-stall", provider: "opencode", workspace: process.cwd(), overdeckHome,
      runtime: stub.runtime, openCodeVersion: "2.6.6", fetch: fetchMock,
    });
    hosts.push(host);
    await host.start();
    vi.useFakeTimers();

    const retrying = (retry: unknown) => stub.sessionUpdate({ sessionUpdate: "session_info_update", _meta: { "opencode/retry": retry } });
    await host.handleOp({ op: "message", content: "hello" });
    await Effect.runPromise(Deferred.await(promptStarted));
    const transcriptPath = join(overdeckHome, "agents", "agent-opencode2-stall", "acp-session.jsonl");
    await retrying({ attempt: 2, error: { message: "Rate limit exceeded." } });
    await retrying(null);
    await vi.advanceTimersByTimeAsync(ACP_TURN_STALL_CHECK_INTERVAL_MS);
    expect(await readFile(transcriptPath, "utf-8")).not.toContain("prompt_stalled");

    await retrying({ attempt: 4, error: { message: "Rate limit exceeded." } });
    await vi.advanceTimersByTimeAsync(ACP_TURN_STALL_CHECK_INTERVAL_MS * 3);
    vi.useRealTimers();
    await Effect.runPromise(Deferred.succeed(promptGate, undefined));
    await host.waitForIdle();

    const stalled = (await readTranscriptEntries(transcriptPath)).filter((entry) => entry.event === "prompt_stalled");
    expect(stalled).toEqual([expect.objectContaining({ content: "opencode is retrying the turn (attempt 4): Rate limit exceeded." })]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers an OpenCode 2.x subagent's permission request once, and shows it in the conversation (PAN-7028)", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime();
    const agentDir = join(overdeckHome, "agents", "agent-opencode2-permission");
    const fetchMock = vi.fn();
    const host = new AcpHost({
      agentId: "agent-opencode2-permission", provider: "opencode", workspace: process.cwd(), overdeckHome,
      runtime: stub.runtime, openCodeVersion: "2.6.6", fetch: fetchMock,
    });
    hosts.push(host);
    // What an earlier launch on 1.x recorded.
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "opencode-port"), "43123\n");
    await host.start();
    await expect(readFile(join(agentDir, "opencode-port"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(agentDir, "opencode-version"), "utf-8")).resolves.toBe("2.6.6\n");

    // Recorded from OpenCode 2.6.6: a background subagent asks to read .env after the parent's turn ended.
    const response = await stub.requestPermission({
      sessionId: "acp-session-1",
      toolCall: { toolCallId: "ses_child:call_1", title: "Read .env COLOR value: .env", kind: "read", status: "pending", rawInput: { path: ".env" } },
      options: [
        { optionId: "once", kind: "allow_once", name: "Allow once" },
        { optionId: "always", kind: "allow_always", name: "Always allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    });
    // "always" would save a permanent rule in the user's own OpenCode project.
    expect(response).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    await host.waitForIdle();

    const transcriptPath = join(agentDir, "acp-session.jsonl");
    const shown = (await parseAcpConversationMessages(transcriptPath)).messages.map((message) => message.text).join("\n");
    expect(shown).toContain('"type":"permission_request","toolCallId":"ses_child:call_1"');
    expect(shown).toContain('"chosenOptionId":"once"');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("tells the user to start again when OpenCode changed behind the cached probe (PAN-7028)", async () => {
    const overdeckHome = await makeHome();
    const detail = "OpenCode changed from 2.6.6 to 1.19.6 since Overdeck last checked it. Start the conversation again.";
    // What the session runtime raises when assertLaunchedOpenCodeVersion throws.
    const startError = new EffectAcpErrors.AcpTransportError({ operation: "call-rpc", method: "authenticate", detail, cause: new Error(detail) });
    const host = new AcpHost({
      agentId: "agent-opencode-changed", provider: "opencode", workspace: process.cwd(), overdeckHome,
      runtime: (await makeStubRuntime({ startError })).runtime, openCodeVersion: "2.6.6",
    });
    await expect(host.start()).rejects.toThrow();
    await expect(readFile(acpLaunchErrorPath(overdeckHome, "agent-opencode-changed"), "utf-8")).resolves.toContain(detail);
  });

  it("reports an unsupported OpenCode version as the launch error, and starts nothing (PAN-7028)", async () => {
    const overdeckHome = await makeHome();
    process.env.OVERDECK_HOME = overdeckHome;
    const binary = join(overdeckHome, "opencode.cjs");
    await writeFile(binary, `#!${process.execPath}\nconsole.log(process.argv[2] === "--version" ? "opencode v3.0.0" : "FLAGS")\n`, { mode: 0o755 });
    const makeRuntime = vi.spyOn(resolveAcpProviderSupport("opencode"), "makeRuntime");
    try {
      await expect(acpHostMain([
        "--agent", "agent-opencode3", "--provider", "opencode", "--workspace", process.cwd(), "--binary-path", binary,
      ])).rejects.toThrow("does not support OpenCode 3.0.0");
      await expect(readFile(acpLaunchErrorPath(overdeckHome, "agent-opencode3"), "utf-8"))
        .resolves.toMatch(/does not support OpenCode 3\.0\.0 .*It supports OpenCode 1\.x and 2\.x/);
      expect(makeRuntime).not.toHaveBeenCalled();
    } finally {
      makeRuntime.mockRestore();
    }
  });

  it("records a stalled turn after the configured inactivity timeout for non-OpenCode providers", async () => {
    const overdeckHome = await makeHome();
    const promptStarted = await Effect.runPromise(Deferred.make<void>());
    const promptGate = await Effect.runPromise(Deferred.make<void>());
    const stub = await makeStubRuntime({ promptStarted, promptGate });
    const fetchMock = vi.fn();
    const host = new AcpHost({
      agentId: "agent-kimi-stall",
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
      fetch: fetchMock,
      turnStallTimeoutMs: 120_000,
    });
    hosts.push(host);
    await host.start();
    vi.useFakeTimers();

    await host.handleOp({ op: "message", content: "think hard" });
    await Effect.runPromise(Deferred.await(promptStarted));
    const transcriptPath = join(overdeckHome, "agents", "agent-kimi-stall", "acp-session.jsonl");
    await vi.advanceTimersByTimeAsync(120_000 - ACP_TURN_STALL_CHECK_INTERVAL_MS);
    expect(await readFile(transcriptPath, "utf-8")).not.toContain("prompt_stalled");
    await vi.advanceTimersByTimeAsync(ACP_TURN_STALL_CHECK_INTERVAL_MS * 4);
    vi.useRealTimers();
    await Effect.runPromise(Deferred.succeed(promptGate, undefined));
    await host.waitForIdle();

    const stalled = (await readTranscriptEntries(transcriptPath))
      .filter((entry) => entry.event === "prompt_stalled");
    expect(stalled).toEqual([
      expect.objectContaining({ content: "No activity from kimi for 2 min; the turn may be stuck." }),
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("parses the turn stall timeout from the environment", () => {
    expect(parseTurnStallTimeoutMs(undefined)).toBe(DEFAULT_ACP_TURN_STALL_TIMEOUT_MS);
    expect(parseTurnStallTimeoutMs("")).toBe(DEFAULT_ACP_TURN_STALL_TIMEOUT_MS);
    expect(parseTurnStallTimeoutMs("90000")).toBe(90_000);
    expect(parseTurnStallTimeoutMs("0")).toBe(0);
    expect(parseTurnStallTimeoutMs("soon")).toBe(DEFAULT_ACP_TURN_STALL_TIMEOUT_MS);
    expect(parseTurnStallTimeoutMs("-5")).toBe(DEFAULT_ACP_TURN_STALL_TIMEOUT_MS);
  });

  it("writes one ordered completion boundary for each successful prompt", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({ assistantResponse: "done" });
    const host = new AcpHost({
      agentId: "agent-multiple-turns",
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
    });
    hosts.push(host);
    await host.start();

    const agentDir = join(overdeckHome, "agents", "agent-multiple-turns");
    const socketPath = join(overdeckHome, "sockets", "acp-agent-multiple-turns.sock");
    const token = (await readFile(join(agentDir, "acp-token"), "utf-8")).trim();

    await expect(postSocket(socketPath, token, { op: "message", content: "first" }))
      .resolves.toEqual({ status: 202, body: { accepted: true, promptId: expect.any(String) } });
    await expect(postSocket(socketPath, token, { op: "message", content: "second" }))
      .resolves.toEqual({ status: 202, body: { accepted: true, promptId: expect.any(String) } });
    await host.waitForIdle();

    const transcript = (await readFile(join(agentDir, "acp-session.jsonl"), "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      transcript
        .filter((entry) => entry.event !== "prompt_queued")
        .map((entry) => [entry.role, entry.event]),
    ).toEqual([
      ["user", undefined],
      ["assistant", undefined],
      ["system", "turn_completed"],
      ["user", undefined],
      ["assistant", undefined],
      ["system", "turn_completed"],
    ]);
    expect(
      transcript
        .filter((entry) => entry.event === "prompt_queued")
        .map((entry) => entry.content),
    ).toEqual(["first", "second"]);
    expect(transcript.filter((entry) => entry.event === "turn_completed")).toEqual([
      expect.objectContaining({ stopReason: "end_turn" }),
      expect.objectContaining({ stopReason: "end_turn" }),
    ]);
  });

  it("records an asynchronous session/prompt failure after accepting delivery", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({ promptError: new Error("provider rejected prompt") });
    const output = makeOutput();
    const host = new AcpHost({
      agentId: "agent-prompt-failure",
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
      stdout: output.writable,
    });
    hosts.push(host);
    await host.start();

    const agentDir = join(overdeckHome, "agents", "agent-prompt-failure");
    const socketPath = join(overdeckHome, "sockets", "acp-agent-prompt-failure.sock");
    const token = (await readFile(join(agentDir, "acp-token"), "utf-8")).trim();
    const response = await postSocket(socketPath, token, {
      op: "message",
      content: "this will fail",
    });

    expect(response).toEqual({ status: 202, body: { accepted: true, promptId: expect.any(String) } });
    await host.waitForIdle();
    expect(output.text()).toContain("[error] provider rejected prompt");
    const transcript = await readFile(join(agentDir, "acp-session.jsonl"), "utf-8");
    expect(transcript).toContain('"content":"provider rejected prompt"');
    expect(transcript).not.toContain('"event":"turn_completed"');
  });

  it("replays durable prompts that lack a terminal record when resuming", async () => {
    const overdeckHome = await makeHome();
    const agentId = "agent-replay-owed";
    const agentDir = join(overdeckHome, "agents", agentId);
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "acp-session.jsonl"), [
      JSON.stringify({
        timestamp: "2026-07-18T10:00:00.000Z",
        role: "system",
        content: "already completed",
        promptId: "prompt-complete",
        event: "prompt_queued",
      }),
      JSON.stringify({
        timestamp: "2026-07-18T10:00:01.000Z",
        role: "system",
        content: "",
        promptId: "prompt-complete",
        event: "turn_completed",
      }),
      JSON.stringify({
        timestamp: "2026-07-18T10:00:02.000Z",
        role: "system",
        content: "still owed",
        promptId: "prompt-owed",
        event: "prompt_queued",
      }),
      JSON.stringify({
        timestamp: "2026-07-18T10:00:03.000Z",
        role: "user",
        content: "still owed",
        promptId: "prompt-owed",
      }),
    ].join("\n") + "\n");
    const stub = await makeStubRuntime({ assistantResponse: "replayed" });
    const host = new AcpHost({
      agentId,
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      resumeSessionId: "persisted-session",
      runtime: stub.runtime,
    });
    hosts.push(host);

    await host.start();
    await host.waitForIdle();

    expect(stub.prompts).toEqual([[{ type: "text", text: "still owed" }]]);
    const transcript = (await readFile(join(agentDir, "acp-session.jsonl"), "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(transcript.filter((entry) => entry.promptId === "prompt-owed")).toEqual([
      expect.objectContaining({ event: "prompt_queued", content: "still owed" }),
      expect.objectContaining({ role: "user", content: "still owed" }),
      expect.objectContaining({ event: "turn_completed" }),
    ]);
  });

  it("registers handlers and captures session updates before startup completes", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({ updateDuringStart: "initializing" });
    const host = new AcpHost({
      agentId: "agent-startup",
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
    });
    hosts.push(host);

    await host.start();
    await host.waitForIdle();

    expect(stub.order).toEqual(["session-handler", "permission-handler", "start"]);
    expect(host.status()).toMatchObject({
      sessionId: "acp-session-1",
      observedSessionUpdates: 1,
    });
    const transcript = await readFile(
      join(overdeckHome, "agents", "agent-startup", "acp-session.jsonl"),
      "utf-8",
    );
    expect(transcript).toContain('"content":"initializing"');

    const permission = await stub.requestPermission({
      sessionId: "acp-session-1",
      toolCall: { toolCallId: "tool-1" },
      options: [
        { optionId: "once", kind: "allow_once", name: "Allow once" },
        { optionId: "always", kind: "allow_always", name: "Always allow" },
      ],
    });
    expect(permission).toEqual({
      outcome: { outcome: "selected", optionId: "always" },
    });
  });

  it("prints Kimi login remediation and does not retry authentication failures", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({
      startError: new Error("authentication required"),
    });
    const output = makeOutput();
    const host = new AcpHost({
      agentId: "agent-auth",
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
      stdout: output.writable,
    });

    await expect(host.start()).rejects.toThrow("authentication required");

    expect(stub.startCalls()).toBe(1);
    expect(output.text().toLowerCase()).toContain("kimi");
    expect(output.text()).toContain("/login");
    await expect(readFile(
      join(overdeckHome, "agents", "agent-auth", "acp-launch-error"),
      "utf-8",
    )).resolves.toContain("/login");
  });

  it("parses a persisted session ID for a resumed runtime", async () => {
    const overdeckHome = await makeHome();
    const stub = await makeStubRuntime({ sessionId: "persisted-session" });
    const host = new AcpHost({
      agentId: "agent-resume",
      provider: "kimi",
      workspace: process.cwd(),
      overdeckHome,
      runtime: stub.runtime,
    });
    hosts.push(host);
    await host.start();

    const persisted = await readPersistedAcpSessionId(overdeckHome, "agent-resume");
    expect(persisted).toBe("persisted-session");
    expect(
      parseAcpHostArgs([
        "--agent",
        "agent-resume",
        "--provider",
        "kimi",
        "--workspace",
        process.cwd(),
        "--binary-path",
        "/opt/kimi/bin/kimi",
        "--effort",
        "low",
        "--resume",
        persisted!,
      ]),
    ).toMatchObject({
      binaryPath: "/opt/kimi/bin/kimi",
      effort: "low",
      resumeSessionId: "persisted-session",
    });
  });

  it("parses --mcp-config into mcpConfig only when it is passed (PAN-4934)", () => {
    const base = ["--agent", "a", "--provider", "opencode", "--workspace", "/w", "--binary-path", "/opt/opencode"];
    expect(parseAcpHostArgs([...base, "--mcp-config", "/h/agents/a/overdeck-mcp.json"]))
      .toMatchObject({ mcpConfig: "/h/agents/a/overdeck-mcp.json" });
    expect(parseAcpHostArgs(base)).not.toHaveProperty("mcpConfig");
  });
});
