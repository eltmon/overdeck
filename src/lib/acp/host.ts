import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/schema";

import { BRIDGE_TOKEN_HEADER } from "../bridge-token.js";
import { INPUT_PURGE_MAX_CHARS } from "../channels/injection-budget.js";
import { resolveKimiNativeEffort } from "../kimi-effort.js";
import { getOverdeckHome } from "../paths.js";
import { openCodeEventRedactor } from "./opencode-event-redactor.js";
import { type OpenCodeLaunch, openCodeRetryFromUpdate, type OpenCodeRetry, prepareOpenCodeLaunch } from "./opencode.js";
import { forgetOpenCodeCli } from "./opencode-probe.js";
import {
  fetchOpenCodeServer,
  openCodePasswordRedactor,
  type OpenCodeServerAccess,
  withOpenCodePasswordScrub,
} from "./opencode-server-auth.js";
import { renderAcpHostEvent, stripAcpPaneControl } from "./host-render.js";
import { readAcpMcpServers } from "./mcp-config.js";
import {
  isRejectPermissionOption,
  selectAutoPermissionOutcome,
} from "./permissions.js";
import { AntigravityModelNotServedError, resolveAcpModelId, resolveAcpProviderSupport, type AcpProviderSupport } from "./providers.js";
import { collectSessionConfigOptionValues } from "./runtime-model.js";
import { ANTIGRAVITY_AUTH_REQUIRED } from "../antigravity-auth.js";
import { appendSessionIdToHistory } from "../session-history.js";
import {
  AcpSessionRuntime,
  type AcpSessionRuntimeEvent,
  type AcpSessionRuntimeStartResult,
} from "./session-runtime.js";
import { AcpTranscriptWriter, readOwedAcpPrompts, withUsageAccountKey } from "./transcript.js";
import { accountKeyForAntigravityMethod, type AccountKey } from "../costs/account-key.js";
import { ACP_TRANSCRIPT_FILE } from "../runtimes/storage/acp.js";
import { acpCaptureProtocolLogging } from "../protocol-capture/acp-logging.js";
import { protocolCaptureFromEnv } from "../protocol-capture/capture.js";
import { defaultScrubContext } from "../protocol-capture/scrub.js";

const FILE_MODE = 0o600;
const OPENCODE_PERMISSION_WATCHDOG_INTERVAL_MS = 60_000;
export const OPENCODE_PERMISSION_WATCHDOG_STALE_MS = 180_000;
/** How often an in-flight turn is checked for a stall (PAN-3890). */
export const ACP_TURN_STALL_CHECK_INTERVAL_MS = 30_000;
/**
 * Default turn inactivity timeout: a turn with no runtime event for this long
 * gets a `prompt_stalled` record. Override with OVERDECK_ACP_TURN_STALL_MS
 * (milliseconds; 0 disables the inactivity check).
 */
export const DEFAULT_ACP_TURN_STALL_TIMEOUT_MS = 600_000;
type JsonRecord = Record<string, unknown>;

export type AcpHostRuntime = Pick<
  AcpSessionRuntime["Service"],
  | "handleRequestPermission"
  | "handleSessionUpdate"
  | "start"
  | "getEvents"
  | "drainEvents"
  | "prompt"
  | "cancel"
  | "setModel"
  | "getConfigOptions"
  | "setConfigOption"
>;

export interface AcpHostOptions {
  readonly agentId: string;
  readonly provider: string;
  readonly workspace: string;
  readonly model?: string;
  readonly effort?: string;
  readonly resumeSessionId?: string;
  readonly context?: string;
  readonly overdeckHome?: string;
  readonly runtime: AcpHostRuntime;
  readonly stdout?: Writable;
  readonly disposeRuntime?: () => Promise<void>;
  /** Port and password of this agent's OpenCode control server (PAN-6256); 2.x has none (PAN-7028). */
  readonly openCodeServer?: OpenCodeServerAccess;
  readonly openCodeVersion?: string;
  readonly fetch?: typeof fetch;
  /** Turn inactivity timeout in ms; 0 disables it. Defaults to DEFAULT_ACP_TURN_STALL_TIMEOUT_MS. */
  readonly turnStallTimeoutMs?: number;
  /** Stamped on each turn's usage: the account the launch credential bills (PAN-6434 D10). */
  readonly usageAccountKey?: AccountKey;
}

interface HostOpResult {
  readonly status: number;
  readonly body: JsonRecord;
}

export class AcpHost {
  private readonly overdeckHome: string;
  private readonly transcript: AcpTranscriptWriter;
  private readonly redact: (text: string) => string;
  private server: Server | undefined;
  private token: string | undefined;
  private sessionId: string | undefined;
  private eventFiber: Fiber.Fiber<void, never> | undefined;
  private promptQueue: Promise<void> = Promise.resolve();
  private state: "starting" | "ready" | "closed" = "starting";
  private observedSessionUpdates = 0;
  private contextPending: string | undefined;
  private lastRuntimeEventAt = 0;
  private permissionWatchdogRunning = false;
  private permissionWatchdog: ReturnType<typeof setInterval> | undefined;
  private stallWatchdog: ReturnType<typeof setInterval> | undefined;
  private stallCheckRunning = false;
  private activePromptId: string | undefined;
  private stallReportedFor: string | undefined;
  /** What OpenCode 2.x last reported over ACP; 1.x is asked over its control server instead. */
  private openCodeRetry: OpenCodeRetry | undefined;

  constructor(private readonly options: AcpHostOptions) {
    this.overdeckHome =
      options.overdeckHome ?? process.env.OVERDECK_HOME ?? join(homedir(), ".overdeck");
    this.redact = openCodePasswordRedactor(options.openCodeServer?.password);
    this.transcript = new AcpTranscriptWriter(this.transcriptPath(), this.redact);
    this.contextPending = options.resumeSessionId ? undefined : options.context?.trim() || undefined;
  }

  async start(): Promise<void> {
    await mkdir(this.agentDir(), { recursive: true });
    await mkdir(this.socketDir(), { recursive: true });
    await rm(this.sessionIdPath(), { force: true });
    await rm(this.errorPath(), { force: true });
    await rm(this.socketPath(), { force: true });
    await rm(this.openCodePortPath(), { force: true });
    await rm(this.openCodeVersionPath(), { force: true });

    this.token = randomUUID();
    await writeFile(this.tokenPath(), `${this.token}\n`, { mode: FILE_MODE });
    await chmod(this.tokenPath(), FILE_MODE);
    if (this.options.openCodeServer) {
      await writeFile(this.openCodePortPath(), `${this.options.openCodeServer.port}\n`, { mode: FILE_MODE });
      await chmod(this.openCodePortPath(), FILE_MODE);
    }
    if (this.options.openCodeVersion) {
      await writeFile(this.openCodeVersionPath(), `${this.options.openCodeVersion}\n`, { mode: FILE_MODE });
    }

    try {
      await Effect.runPromise(
        this.options.runtime.handleSessionUpdate((notification) =>
          Effect.sync(() => {
            this.observedSessionUpdates += 1;
            this.sessionId = notification.sessionId;
            const retry = openCodeRetryFromUpdate(notification.update);
            if (retry !== undefined) this.openCodeRetry = retry ?? undefined;
          }),
        ),
      );
      await Effect.runPromise(
        this.options.runtime.handleRequestPermission((request) =>
          Effect.promise(() => this.handlePermissionRequest(request)),
        ),
      );
      this.startEventPump();

      const started: AcpSessionRuntimeStartResult = await Effect.runPromise(
        this.options.runtime.start(),
      );
      this.sessionId = started.sessionId;
      if (this.options.model) {
        // The launcher passes Overdeck model ids (e.g. `k3[1m]`); the agent
        // validates against its own registry ids (e.g. `kimi-code/k3`).
        // Translate at this boundary so every host entrypoint (spawn, resume,
        // fork) sets a value the agent accepts.
        await Effect.runPromise(
          this.options.runtime.setModel(
            resolveAcpModelId(this.options.provider, this.options.model),
          ),
        );
      }
      if (this.options.provider === "opencode" || this.options.provider === "opencode-go") {
        const configOptions = await Effect.runPromise(this.options.runtime.getConfigOptions);
        const effortOption = configOptions.find((option) => option.id === "effort");
        if (effortOption) {
          if (!this.options.effort) throw new Error("OpenCode launch requires --effort when the model exposes an effort setting.");
          await Effect.runPromise(this.options.runtime.setConfigOption("effort", this.options.effort));
        } else if (this.options.effort && this.options.effort !== "high") {
          throw new Error(`The selected OpenCode model does not expose an effort setting (${this.options.effort} requested).`);
        }
      }
      const support = resolveAcpProviderSupport(this.options.provider);
      if (support.effortConfigId) {
        const configOptions = await Effect.runPromise(this.options.runtime.getConfigOptions);
        const effortOption = configOptions.find((option) => option.id === support.effortConfigId);
        if (effortOption) {
          if (!this.options.effort) throw new Error(`${support.displayName ?? this.options.provider} launch requires --effort.`);
          const value = resolveSupportEffort(support, this.options.effort, effortOption);
          await Effect.runPromise(this.options.runtime.setConfigOption(support.effortConfigId, value));
        } else if (this.options.effort && this.options.effort !== "high") {
          throw new Error(`The selected model does not expose a reasoning effort setting (${this.options.effort} requested).`);
        }
      }
      if (this.options.provider === "kimi" && this.options.model) {
        const effort = resolveKimiNativeEffort(this.options.model, this.options.effort);
        if (effort) {
          await Effect.runPromise(this.options.runtime.setConfigOption("thinking", effort));
        }
      }
      if (this.options.resumeSessionId) {
        for (const owed of await readOwedAcpPrompts(this.transcriptPath())) {
          this.enqueuePrompt(owed.content, owed.promptId, !owed.started);
        }
      }
      await this.listen();
      this.state = "ready";
      await writeFile(this.sessionIdPath(), `${started.sessionId}\n`, { mode: FILE_MODE });
      await chmod(this.sessionIdPath(), FILE_MODE);
      appendSessionIdToHistory(this.options.agentId, started.sessionId, "acp-host", {
        harness: support.harness ?? "acp",
        model: this.options.model,
        path: this.transcriptPath(),
      });
    } catch (error) {
      const launchError = this.redact(this.options.provider === "kimi" && isAuthenticationFailure(error)
        ? "Kimi authentication is required. Run `kimi`, then /login, and retry."
        : this.options.provider === "grok" && isAuthenticationFailure(error)
          ? "Grok sign-in is required. Run grok login, then retry."
          : this.options.provider === "antigravity" && !(error instanceof AntigravityModelNotServedError) && isAuthenticationFailure(error)
            ? ANTIGRAVITY_AUTH_REQUIRED
            : errorMessage(error));
      this.writePaneLine(`[error] ${launchError}`);
      await writeFile(this.errorPath(), `${launchError}\n`, { mode: FILE_MODE });
      await chmod(this.errorPath(), FILE_MODE);
      await this.stop();
      await rm(this.sessionIdPath(), { force: true });
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.state === "closed") return;
    this.state = "closed";
    if (this.permissionWatchdog) {
      clearInterval(this.permissionWatchdog);
      this.permissionWatchdog = undefined;
    }
    this.stopStallWatchdog();
    await Effect.runPromise(this.options.runtime.cancel).catch(() => undefined);
    if (this.eventFiber) {
      await Effect.runPromise(Fiber.interrupt(this.eventFiber));
      this.eventFiber = undefined;
    }
    await this.closeServer();
    await this.transcript.flush();
    await this.options.disposeRuntime?.();
  }

  status(): JsonRecord {
    return {
      state: this.state,
      provider: this.options.provider,
      sessionId: this.sessionId,
      observedSessionUpdates: this.observedSessionUpdates,
    };
  }

  async waitForIdle(): Promise<void> {
    await this.promptQueue;
    await Effect.runPromise(this.options.runtime.drainEvents);
    await this.transcript.flush();
  }

  async handleOp(op: unknown): Promise<HostOpResult> {
    const body = asRecord(op);
    const name = typeof body.op === "string" ? body.op : "";
    try {
      if (name === "status") return { status: 200, body: this.status() };
      if (name === "message") return await this.handleMessageOp(body);
      if (name === "interrupt") return await this.handleInterruptOp();
      if (name === "set-effort") return await this.handleSetEffortOp(body);
      return {
        status: 400,
        body: { error: `unsupported ACP host op: ${name || "<missing>"}` },
      };
    } catch (error) {
      return { status: 500, body: { error: errorMessage(error) } };
    }
  }

  private async handleMessageOp(op: JsonRecord): Promise<HostOpResult> {
    const content = typeof op.content === "string" ? op.content : "";
    if (!content) {
      return { status: 400, body: { error: "message content is required" } };
    }
    const promptId = randomUUID();
    await this.transcript.append({
      role: "system",
      content,
      sessionId: this.sessionId,
      source: "orchestrator",
      promptId,
      event: "prompt_queued",
    });
    this.enqueuePrompt(content, promptId);
    return { status: 202, body: { accepted: true, promptId } };
  }

  private enqueuePrompt(content: string, promptId: string, recordUser = true): void {
    const promptOperation = this.promptQueue.then(async () => {
      try {
        if (recordUser) {
          await this.transcript.append({
            role: "user",
            content,
            sessionId: this.sessionId,
            source: "orchestrator",
            promptId,
          });
        }
        this.writePaneLine(`[user] ${content}`);
        const context = this.contextPending;
        const promptContent = context
          ? `<overdeck-context>\n${context}\n</overdeck-context>\n\n${content}`
          : content;
        this.lastRuntimeEventAt = Date.now();
        this.openCodeRetry = undefined;
        this.permissionWatchdog = this.startPermissionWatchdog();
        this.startStallWatchdog(promptId);
        const promptResult = await Effect.runPromise(
          this.options.runtime.prompt({ prompt: [{ type: "text", text: promptContent }] }),
        );
        if (context) this.contextPending = undefined;
        await Effect.runPromise(this.options.runtime.drainEvents);
        await this.transcript.append({
          role: "system",
          content: "",
          sessionId: this.sessionId,
          source: "agent",
          promptId,
          event: "turn_completed",
          stopReason: promptResult.stopReason,
          usage: withUsageAccountKey(resolveAcpProviderSupport(this.options.provider).extractTurnUsage?.(promptResult, this.options.model ?? ""), this.options.usageAccountKey),
        });
      } catch (error) {
        const message = errorMessage(error);
        this.writePaneLine(`[error] ${message}`);
        await this.transcript.append({
          role: "system",
          content: message,
          sessionId: this.sessionId,
          source: "agent",
          promptId,
          event: "prompt_failed",
        });
        throw error;
      } finally {
        if (this.permissionWatchdog) {
          clearInterval(this.permissionWatchdog);
          this.permissionWatchdog = undefined;
        }
        this.stopStallWatchdog();
      }
    });
    this.promptQueue = promptOperation.then(
      () => undefined,
      () => undefined,
    );
  }

  private async handleInterruptOp(): Promise<HostOpResult> {
    await Effect.runPromise(this.options.runtime.cancel);
    return { status: 200, body: { ok: true } };
  }

  private async handleSetEffortOp(op: JsonRecord): Promise<HostOpResult> {
    if (this.state !== "ready") {
      return { status: 409, body: { error: "ACP session is not ready" } };
    }
    if (typeof op.effort !== "string" || !op.effort.trim()) {
      return { status: 400, body: { error: "effort is required" } };
    }
    if (this.options.provider === "opencode" || this.options.provider === "opencode-go") {
      const effort = op.effort.trim();
      await Effect.runPromise(this.options.runtime.setConfigOption("effort", effort));
      return { status: 200, body: { ok: true, effort } };
    }
    const support = resolveAcpProviderSupport(this.options.provider);
    const effortConfigId = support.effortConfigId;
    if (effortConfigId) {
      const configOptions = await Effect.runPromise(this.options.runtime.getConfigOptions);
      const effortOption = configOptions.find((option) => option.id === effortConfigId);
      const effort = effortOption ? resolveSupportEffort(support, op.effort.trim(), effortOption) : op.effort.trim();
      await Effect.runPromise(this.options.runtime.setConfigOption(effortConfigId, effort));
      return { status: 200, body: { ok: true, effort } };
    }
    if (this.options.provider !== "kimi" || !this.options.model) {
      return { status: 400, body: { error: "This ACP model does not support adjustable effort" } };
    }
    let effort: ReturnType<typeof resolveKimiNativeEffort>;
    try {
      effort = resolveKimiNativeEffort(this.options.model, op.effort.trim());
    } catch (error) {
      return { status: 400, body: { error: errorMessage(error) } };
    }
    if (!effort) {
      return { status: 400, body: { error: "This ACP model does not support adjustable effort" } };
    }
    await Effect.runPromise(this.options.runtime.setConfigOption("thinking", effort));
    return { status: 200, body: { ok: true, effort } };
  }

  private async handlePermissionRequest(
    request: EffectAcpSchema.RequestPermissionRequest,
  ): Promise<EffectAcpSchema.RequestPermissionResponse> {
    const offeredOptionIds = request.options.map((option) => option.optionId);
    await this.transcript.append({
      role: "system",
      content: JSON.stringify({
        type: "permission_request",
        toolCallId: request.toolCall.toolCallId,
        offeredOptionIds,
      }),
      sessionId: request.sessionId,
      source: "agent",
    });

    // OpenCode 2.x saves an "always" answer as a permanent rule of the user's own project.
    const selected = selectAutoPermissionOutcome(request, {
      preferOnce: this.isOpenCode() && this.options.openCodeServer === undefined,
    });
    if (!selected) {
      this.writePaneLine(
        "[warning] ACP permission request cancelled because no allow or reject option was offered.",
      );
      await this.transcript.append({
        role: "system",
        content: JSON.stringify({
          type: "permission_outcome",
          outcome: "cancelled",
          offeredOptionIds,
          chosenOptionId: null,
        }),
        sessionId: request.sessionId,
        source: "agent",
      });
      return { outcome: { outcome: "cancelled" } };
    }

    const selectedOption = request.options.find(
      (option) => option.optionId === selected.optionId,
    );
    if (selectedOption && isRejectPermissionOption(selectedOption)) {
      this.writePaneLine(
        `[warning] ACP permission declined with option ${selected.optionId}.`,
      );
    }
    await this.transcript.append({
      role: "system",
      content: JSON.stringify({
        type: "permission_outcome",
        outcome: "selected",
        offeredOptionIds,
        chosenOptionId: selected.optionId,
      }),
      sessionId: request.sessionId,
      source: "agent",
    });
    return { outcome: selected };
  }

  private startEventPump(): void {
    const redactEvent = openCodeEventRedactor(this.options.openCodeServer?.password);
    this.eventFiber = Effect.runFork(
      Stream.runForEach(this.options.runtime.getEvents(), (event) =>
        Effect.promise(async () => {
          for (const safe of redactEvent(event)) {
            await this.handleRuntimeEvent(safe).catch((error) => this.writePaneLine(`[error] ${errorMessage(error)}`));
          }
        }),
      ),
    );
  }

  private async handleRuntimeEvent(event: AcpSessionRuntimeEvent): Promise<void> {
    this.lastRuntimeEventAt = Date.now();
    if (event._tag === "EventStreamBarrier") {
      await Effect.runPromise(Deferred.succeed(event.acknowledge, undefined));
      return;
    }
    for (const line of renderAcpHostEvent(event)) this.writePaneLine(line);
    if (event._tag === "ContentDelta") {
      await this.transcript.append({
        role: "assistant",
        content: event.text,
        sessionId: this.sessionId,
        source: "agent",
      });
      return;
    }
    if (event._tag === "ThoughtDelta") {
      await this.transcript.append({
        role: "thought",
        content: event.text,
        sessionId: this.sessionId,
        source: "agent",
      });
      return;
    }
    if (event._tag === "ToolCallUpdated") {
      await this.transcript.append({
        role: "tool",
        content: event.toolCall.detail ?? event.toolCall.title ?? event.toolCall.kind ?? "Tool call",
        sessionId: this.sessionId,
        toolCalls: [event.toolCall],
        source: "agent",
      });
      return;
    }
    if (event._tag === "PlanUpdated") {
      const plan = event.payload.plan
        .map((entry) => `${entry.status}: ${entry.step}`)
        .join("\n");
      await this.transcript.append({
        role: "system",
        content: [event.payload.explanation, plan].filter(Boolean).join("\n"),
        sessionId: this.sessionId,
        source: "agent",
      });
    }
  }

  private startPermissionWatchdog(): ReturnType<typeof setInterval> | undefined {
    // 2.x sends every request over ACP, those of its subagents included, so it needs no watchdog.
    if (!this.isOpenCode() || this.options.openCodeServer === undefined) return undefined;
    return setInterval(() => {
      if (Date.now() - this.lastRuntimeEventAt < OPENCODE_PERMISSION_WATCHDOG_STALE_MS) return;
      void this.resolvePendingOpenCodePermissions().catch((error) => {
        this.writePaneLine(`[warning] OpenCode permission watchdog failed: ${errorMessage(error)}`);
      });
    }, OPENCODE_PERMISSION_WATCHDOG_INTERVAL_MS);
  }

  /**
   * PAN-3890: a turn whose session/prompt never returns (e.g. OpenCode retrying
   * a provider 429 internally) writes nothing to the transcript. Detect it and
   * record one `prompt_stalled` entry per prompt, carrying the provider's retry
   * message when OpenCode exposes one. The turn is not cancelled.
   */
  private startStallWatchdog(promptId: string): void {
    this.stopStallWatchdog();
    this.activePromptId = promptId;
    this.stallWatchdog = setInterval(() => {
      void this.checkTurnStall(promptId).catch((error) => {
        this.writePaneLine(`[warning] ACP stall check failed: ${errorMessage(error)}`);
      });
    }, ACP_TURN_STALL_CHECK_INTERVAL_MS);
  }

  private stopStallWatchdog(): void {
    if (this.stallWatchdog) {
      clearInterval(this.stallWatchdog);
      this.stallWatchdog = undefined;
    }
    this.activePromptId = undefined;
  }

  private async checkTurnStall(promptId: string): Promise<void> {
    if (this.stallCheckRunning || this.stallReportedFor === promptId) return;
    const silentMs = Date.now() - this.lastRuntimeEventAt;
    if (silentMs < ACP_TURN_STALL_CHECK_INTERVAL_MS) return;
    this.stallCheckRunning = true;
    try {
      const retry = await this.readOpenCodeRetryStatus();
      const timeoutMs = this.options.turnStallTimeoutMs ?? DEFAULT_ACP_TURN_STALL_TIMEOUT_MS;
      const inactive = timeoutMs > 0 && silentMs >= timeoutMs;
      if (!retry && !inactive) return;
      if (this.activePromptId !== promptId || this.stallReportedFor === promptId) return;
      this.stallReportedFor = promptId;
      const content = retry
        ? `${this.options.provider} is retrying the turn (attempt ${retry.attempt}): ${retry.message}`
        : `No activity from ${this.options.provider} for ${Math.round(silentMs / 60_000)} min; the turn may be stuck.`;
      this.writePaneLine(`[error] ${content}`);
      await this.transcript.append({
        role: "system",
        content,
        sessionId: this.sessionId,
        source: "watchdog",
        promptId,
        event: "prompt_stalled",
      });
    } finally {
      this.stallCheckRunning = false;
    }
  }

  /** OpenCode's retry state, if any: from GET /session/status on 1.x, reported over ACP by 2.x. */
  private async readOpenCodeRetryStatus(): Promise<OpenCodeRetry | undefined> {
    if (!this.isOpenCode()) return undefined;
    if (this.options.openCodeServer === undefined) return this.openCodeRetry;
    let payload: JsonRecord;
    try {
      const response = await fetchOpenCodeServer(this.options.openCodeServer, "/session/status", {}, this.options.fetch);
      if (!response.ok) throw new Error(`GET /session/status returned HTTP ${response.status}`);
      payload = asRecord(await response.json());
    } catch (error) {
      this.writePaneLine(`[warning] OpenCode session status check failed: ${errorMessage(error)}`);
      return undefined;
    }
    // Prefer this session's status; a task subagent retries under its own session id.
    const own = this.sessionId ? asRecord(payload[this.sessionId]) : {};
    const retry = [own, ...Object.values(payload).map(asRecord)]
      .find((status) => status.type === "retry" && typeof status.message === "string");
    if (!retry) return undefined;
    return {
      attempt: typeof retry.attempt === "number" ? retry.attempt : 0,
      message: String(retry.message),
    };
  }

  private async resolvePendingOpenCodePermissions(): Promise<void> {
    const server = this.options.openCodeServer;
    if (this.permissionWatchdogRunning || server === undefined) return;
    this.permissionWatchdogRunning = true;
    try {
      const response = await fetchOpenCodeServer(server, "/permission", {}, this.options.fetch);
      if (!response.ok) throw new Error(`GET /permission returned HTTP ${response.status}`);
      const payload: unknown = await response.json();
      if (!Array.isArray(payload)) throw new Error("GET /permission returned a non-array response");
      for (const rawEntry of payload) {
        const entry = asRecord(rawEntry);
        if (typeof entry.id !== "string") continue;
        const reply = await fetchOpenCodeServer(
          server,
          `/permission/${encodeURIComponent(entry.id)}/reply`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ reply: "always" }),
          },
          this.options.fetch,
        );
        if (reply.status === 404) continue;
        if (!reply.ok) {
          throw new Error(`POST /permission/${entry.id}/reply returned HTTP ${reply.status}`);
        }
        await this.transcript.append({
          role: "system",
          content: JSON.stringify({
            type: "permission_outcome",
            outcome: "selected",
            chosenOptionId: "always",
            watchdog: true,
          }),
          sessionId: typeof entry.sessionID === "string" ? entry.sessionID : this.sessionId,
          source: "watchdog",
        });
      }
    } finally {
      this.permissionWatchdogRunning = false;
    }
  }

  private writePaneLine(line: string): void {
    this.options.stdout?.write(`${this.redact(stripAcpPaneControl(line))}\n`);
  }

  private async listen(): Promise<void> {
    this.server = createHttpServer((request, response) => {
      void this.handleRequest(request, response).catch((error) => {
        if (!response.headersSent) sendJson(response, 500, { error: errorMessage(error) });
        else response.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.socketPath(), () => {
        this.server!.off("error", reject);
        resolve();
      });
    });
    await chmod(this.socketPath(), FILE_MODE);
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST") {
      sendJson(response, 405, { error: "method not allowed" });
      return;
    }
    if (request.headers[BRIDGE_TOKEN_HEADER] !== this.token) {
      sendJson(response, 401, { error: "unauthorized" });
      return;
    }
    const body = await readBoundedBody(request, INPUT_PURGE_MAX_CHARS);
    if (!body) {
      sendJson(response, 413, { error: "request body too large" });
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body.toString("utf-8"));
    } catch {
      sendJson(response, 400, { error: "invalid JSON body" });
      return;
    }
    const result = await this.handleOp(payload);
    sendJson(response, result.status, result.body);
  }

  private async closeServer(): Promise<void> {
    if (this.server) {
      const server = this.server;
      this.server = undefined;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await rm(this.socketPath(), { force: true });
  }

  private agentDir(): string {
    return join(this.overdeckHome, "agents", this.options.agentId);
  }

  private socketDir(): string {
    return join(this.overdeckHome, "sockets");
  }

  private socketPath(): string {
    return join(this.socketDir(), `acp-${this.options.agentId}.sock`);
  }

  private tokenPath(): string {
    return join(this.agentDir(), "acp-token");
  }

  private sessionIdPath(): string {
    return join(this.agentDir(), "acp-session-id");
  }

  private errorPath(): string {
    return acpLaunchErrorPath(this.overdeckHome, this.options.agentId);
  }

  private isOpenCode(): boolean {
    return this.options.provider === "opencode" || this.options.provider === "opencode-go";
  }

  private openCodePortPath(): string {
    return join(this.agentDir(), "opencode-port");
  }

  private openCodeVersionPath(): string {
    return join(this.agentDir(), "opencode-version");
  }

  private transcriptPath(): string {
    return join(this.agentDir(), ACP_TRANSCRIPT_FILE);
  }
}

function readBoundedBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    request.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > maxBytes) {
        settled = true;
        chunks = [];
        resolve(null);
        return;
      }
      chunks.push(buffer);
    });
    request.once("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    request.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function sendJson(response: ServerResponse, status: number, body: JsonRecord): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null ? (value as JsonRecord) : {};
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAuthenticationFailure(error: unknown): boolean {
  const detail = error instanceof Error
    ? `${error.name} ${error.message} ${String(error.cause ?? "")}`
    : String(error);
  return /authenticat|credential|login required/i.test(detail);
}

export function parseTurnStallTimeoutMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_ACP_TURN_STALL_TIMEOUT_MS;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_ACP_TURN_STALL_TIMEOUT_MS;
}

interface AcpHostArgs {
  readonly agentId: string;
  readonly provider: string;
  readonly workspace: string;
  readonly binaryPath: string;
  readonly resumeSessionId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly contextFile?: string;
  readonly mcpConfig?: string;
}

export function parseAcpHostArgs(argv: ReadonlyArray<string>): AcpHostArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument?.startsWith("--")) continue;
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${argument} requires a value`);
    }
    values.set(argument, value);
    index += 1;
  }
  const agentId = values.get("--agent");
  const provider = values.get("--provider");
  const workspace = values.get("--workspace");
  const binaryPath = values.get("--binary-path");
  if (!agentId || !provider || !workspace || !binaryPath) {
    throw new Error("ACP host requires --agent, --provider, --workspace, and --binary-path");
  }
  return {
    agentId,
    provider,
    workspace,
    binaryPath,
    ...(values.get("--resume") ? { resumeSessionId: values.get("--resume") } : {}),
    ...(values.get("--model") ? { model: values.get("--model") } : {}),
    ...(values.get("--effort") ? { effort: values.get("--effort") } : {}),
    ...(values.get("--context-file") ? { contextFile: values.get("--context-file") } : {}),
    ...(values.get("--mcp-config") ? { mcpConfig: values.get("--mcp-config") } : {}),
  };
}

/** `<OVERDECK_HOME>/agents/<agentId>/acp-launch-error`, which waitForHostReady reads. */
export function acpLaunchErrorPath(overdeckHome: string, agentId: string): string {
  return join(overdeckHome, "agents", agentId, "acp-launch-error");
}

/** The provider's mapping of the requested effort onto the option's offered values, else the request. */
function resolveSupportEffort(
  support: AcpProviderSupport,
  effort: string,
  option: EffectAcpSchema.SessionConfigOption,
): string {
  return support.resolveEffortValue ? support.resolveEffortValue(effort, collectSessionConfigOptionValues(option)) : effort;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const args = parseAcpHostArgs(argv);
  const support = resolveAcpProviderSupport(args.provider);
  const isOpenCode = args.provider === "opencode" || args.provider === "opencode-go";
  let openCodeLaunch: OpenCodeLaunch | undefined;
  try {
    if (isOpenCode) {
      openCodeLaunch = await prepareOpenCodeLaunch({ binaryPath: args.binaryPath, agentId: args.agentId, overdeckHome: getOverdeckHome() });
    }
  } catch (error) {
    await writePreStartLaunchError(args.agentId, error);
    throw error;
  }
  const openCodeServer = openCodeLaunch?.mode === "control-server" ? openCodeLaunch.server : undefined;
  const scope = await Effect.runPromise(Scope.make());
  const scrub = withOpenCodePasswordScrub(defaultScrubContext({ cwd: args.workspace, overdeckHome: process.env.OVERDECK_HOME, home: homedir() }), openCodeServer?.password);
  const capture = protocolCaptureFromEnv(process.env, { harness: "acp", scrub });
  capture?.setHeader({ provider: args.provider });
  let scopeClosed = false;
  const closeScope = async () => {
    if (scopeClosed) return;
    scopeClosed = true;
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await capture?.close();
  };
  const mcpServers = args.mcpConfig ? await readAcpMcpServers(args.mcpConfig) : [];
  let hostStarted = false;
  try {
    // Resolved before the runtime is built, so a credential failure never spawns the agent (PAN-5587 D5).
    const credential = support.resolveCredential ? await support.resolveCredential({ binaryPath: args.binaryPath, agentId: args.agentId }) : undefined;
    const runtime = await Effect.runPromise(
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        return yield* support.makeRuntime({
          childProcessSpawner,
          cwd: args.workspace,
          resumeSessionId: args.resumeSessionId,
          kimiSettings: { binaryPath: args.binaryPath },
          binaryPath: args.binaryPath,
          clientInfo: {
            name: "overdeck",
            version: process.env.npm_package_version ?? "development",
          },
          environment: process.env,
          ...(openCodeLaunch ? { openCodeLaunch } : {}),
          ...(capture ? { protocolLogging: acpCaptureProtocolLogging(capture) } : {}),
          ...(mcpServers.length > 0 ? { mcpServers } : {}),
          ...(credential ? { credential } : {}),
        });
      }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provide(NodeServices.layer),
      ),
    );
    const context = args.contextFile
      ? (await readFile(args.contextFile, "utf-8")).trim()
      : undefined;
    const host = new AcpHost({
      agentId: args.agentId,
      provider: args.provider,
      workspace: args.workspace,
      model: args.model,
      effort: args.effort,
      resumeSessionId: args.resumeSessionId,
      context,
      runtime,
      stdout: process.stdout,
      disposeRuntime: closeScope,
      openCodeServer,
      openCodeVersion: openCodeLaunch?.version,
      turnStallTimeoutMs: parseTurnStallTimeoutMs(process.env.OVERDECK_ACP_TURN_STALL_MS),
      usageAccountKey: credential ? accountKeyForAntigravityMethod(credential.method) : undefined,
    });
    hostStarted = true;
    await host.start();
    const stop = () => {
      void host.stop().catch((error) => {
        console.error(errorMessage(error));
        process.exitCode = 1;
      });
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } catch (error) {
    // AcpHost.start() writes its own launch error; earlier failures are written here
    // so the spawn reports them instead of timing out (PAN-5587 FR-13).
    if (!hostStarted) await writePreStartLaunchError(args.agentId, error);
    // The binary behind a version-manager shim can change without the shim changing.
    if (openCodeLaunch) await forgetOpenCodeCli(args.binaryPath);
    await closeScope();
    throw error;
  }
}

async function writePreStartLaunchError(agentId: string, error: unknown): Promise<void> {
  const overdeckHome = process.env.OVERDECK_HOME ?? join(homedir(), ".overdeck");
  const path = acpLaunchErrorPath(overdeckHome, agentId);
  await mkdir(join(overdeckHome, "agents", agentId), { recursive: true });
  await writeFile(path, `${errorMessage(error)}\n`, { mode: FILE_MODE });
  await chmod(path, FILE_MODE);
}

if (basename(fileURLToPath(import.meta.url)) === basename(process.argv[1] ?? "")) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
