import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { request as httpRequest } from 'node:http';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { Effect } from 'effect';
import type { RuntimeName } from '../runtimes/types.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { hostDisplayName, hostSocketPath, hostTokenFile, hostTransportFor, type HostTransport } from '../runtimes/host-transport.js';
import { markKimiContextDelivered, prepareKimiMessage, type PreparedKimiMessage } from '../runtimes/kimi-context-envelope.js';
import type { AgentState } from '../agents.js';
import type { PromptResult, PromptSender } from '../terminal-backends/types.js';
import { isSupervisorSteerAck, SUPERVISOR_PREDATES_STEER, type SubmitMode } from '../terminal-backends/steer-keys.js';
import {
  normalizeAgentId,
  getAgentState,
  saveAgentState,
  getAgentDir,
  waitForPromptReady,
  SESSION_EXITED_BEFORE_KICKOFF,
} from '../agents.js';
import { isPaneDead, sendKeys, sessionExists } from '../tmux.js';
import { tmuxPermissionPromptOnScreen } from './tmux-permission-prompt.js';
import { checkPrompt, senderFromEnv, tokensFromLaunchMetadata } from '../terminal-backends/prompt-guard.js';
import { selectTerminalBackend } from '../terminal-backends/select.js';
import { describeHerdrRefusal, textLeftInComposer } from '../terminal-backends/agent-pane-io.js';
import { isPromptDropped, isPromptRefused, isUnsupported } from '../terminal-backends/types.js';
import { failMissingTmuxTargetOnHerdr } from './delivery-herdr-host.js';
import { completeKeyedSubmit, sendKeysDedup } from '../tmux-dedup.js';
import { BRIDGE_TOKEN_HEADER, readBridgeToken } from '../bridge-token.js';
import { PTY_TOKEN_HEADER, readPtyToken } from '../pty-token.js';
import {
  SUPERVISOR_CLIENT_MARGIN_MS,
  supervisorInjectionBudgetMs,
} from '../channels/injection-budget.js';
import {
  captureSidechainOffsets,
  captureTranscriptUserRecordSnapshot,
  probeSidechainsSince,
  probeTranscriptSince,
  type TranscriptUserRecordSnapshot,
} from '../transcript-landing.js';

/**
 * `terminal.backend` from config.yaml, for the D10 selection. Read lazily: the
 * delivery door must not pull the config loader into its module graph.
 */
async function loadTerminalBackendConfig(): Promise<{ terminal?: { backend?: 'herdr' | 'tmux' } }> {
  try {
    const { loadConfigSync } = await import('../config-yaml.js');
    return loadConfigSync().config as { terminal?: { backend?: 'herdr' | 'tmux' } };
  } catch {
    return {};
  }
}

/**
 * The target's harness: its agent state, or — for a conversation, which has no
 * agent state — the conversation row (PAN-3921, review of #4104 F4).
 */
async function targetHarness(agentId: string, state: AgentState | null): Promise<RuntimeName | undefined> {
  if (state?.harness) return state.harness;
  if (!agentId.startsWith('conv-')) return undefined;
  try {
    const { getConversationByTmuxSession } = await import('../overdeck/conversations.js');
    return getConversationByTmuxSession(agentId)?.harness ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Does this agent run behind a host process with its own delivery socket?
 * codex app-server (the default codex transport), ACP/opencode and Prime Agent do;
 * codex in `transport: tui` mode does not.
 */
async function isHostBackedTarget(harness: RuntimeName | undefined): Promise<boolean> {
  if (hostTransportFor(harness) !== null) return true;
  if (harness !== 'codex') return false;
  try {
    const { loadConfigSync } = await import('../config-yaml.js');
    const loaded = loadConfigSync() as { config?: { codex?: { transport?: string } } };
    return loaded.config?.codex?.transport !== 'tui';
  } catch {
    return true;
  }
}

/**
 * Which backend this host delivers through. Resolved once per process: the
 * answer is the host's policy (env, `terminal.backend`, default herdr —
 * PAN-3956), not a property of the message.
 */
let backendSelection: Promise<'herdr' | 'tmux'> | null = null;

function deliveryBackendName(): Promise<'herdr' | 'tmux'> {
  backendSelection ??= loadTerminalBackendConfig()
    .then((config) => selectTerminalBackend(config))
    .then((selection) => selection.backend)
    .catch(() => 'herdr' as const);
  return backendSelection;
}

/** Tests reset the memoized host selection. */
export function resetDeliveryBackendSelection(): void {
  backendSelection = null;
}

export type DeliveryResult = {
  ok: boolean;
  path: 'app-server' | HostTransport | 'supervisor' | 'channels' | 'tmux' | 'pi' | 'codex' | 'herdr';
  failure?: string;
  /** True when the delivery was suppressed by the keyed dedup record — the
   * side effect already happened on an earlier call with the same key. */
  deduplicated?: boolean;
  /** For `submit: 'steer'` (PAN-4292): false when the tier pressed Enter instead; `failure` says why. */
  steered?: boolean;
};

export interface DeliverAgentMessageOptions {
  /** Conversation sessions have no AgentState; identify their Kimi context explicitly. */
  kimiContext?: { workspace: string; sessionId?: string };
  /** Runtime-owned precomposition seam; prevents the shared Kimi guard from nesting envelopes. */
  preparedKimiContext?: PreparedKimiMessage;
  /**
   * Idempotency key (PAN-2997). Keyed deliveries are deduplicated by the
   * crash-independent delivery component, not by dashboard-side state: the
   * PTY supervisor reserves the key synchronously before injecting and
   * completes it only after the content-plus-Enter injection succeeds, and
   * the tmux fallback keeps a two-phase (pending/terminal) per-session marker
   * owned by the tmux server across the whole paste-settle-submit
   * transaction. A dashboard crash anywhere in those flows can therefore
   * neither lose nor duplicate a keyed message.
   *
   * Keyed payloads are ONLY routed through those two tiers. The
   * app-server/ACP/Channels tiers acknowledge receipt without enforcing the
   * key, so they are skipped in auto mode and rejected when requested
   * explicitly — a crash after their visible side effect but before the
   * caller's acknowledgment would otherwise replay the wake.
   */
  dedupKey?: string;
  /**
   * Idempotency key for the prompt guard (PAN-3917 FR-17). A repeat of the
   * same id for the same target inside the guard's window is dropped and the
   * reason is reported. Callers that do not pass one get a fresh id per call,
   * so nothing is dropped by accident — a retry of a FAILED delivery must use
   * a new id, because the guard records an id when it admits it.
   */
  messageId?: string;
  /**
   * Who is sending. Defaults to this process's `OVERDECK_AGENT_ID` (an
   * operator shell with none is treated as an operator conversation).
   */
  sender?: PromptSender;
  /**
   * PAN-4292: `steer` presses Claude Code's send-now chord instead of Enter. Herdr, supervisor and
   * tmux carry it; other tiers answer `steer-unsupported: <tier>`, never a plain submit. Never keyed.
   */
  submit?: SubmitMode;
}

/**
 * PAN-1988: resume / feedback / continue delivery must be RESILIENT. When an agent is pinned to
 * the strict 'supervisor' transport — which throws with NO fallback when its echo-confirmation
 * fails (the recurring "input echo confirmation failed" that left review feedback undelivered to
 * the work agent every round) — deliver via 'auto' instead, so a supervisor failure falls back to
 * the proven tmux paste-buffer and the message still lands. Other explicit methods
 * ('tmux'/'channels'/'auto') are preserved. The strict 'supervisor' contract itself (PAN-1769) is
 * intentionally left intact in deliverAgentMessage for callers that opt into it directly.
 */
export function resilientDeliveryMethod(
  method: 'auto' | 'supervisor' | 'channels' | 'tmux' | undefined,
): 'auto' | 'supervisor' | 'channels' | 'tmux' | undefined {
  return method === 'supervisor' ? 'auto' : method;
}

/**
 * Resolve OVERDECK_HOME — same fallback semantics as overdeck-bridge.
 */
function overdeckHomeForSockets(): string {
  return process.env.OVERDECK_HOME ?? join(homedir(), '.overdeck');
}

function overdeckHomeForChannels(): string {
  return overdeckHomeForSockets();
}

/**
 * Append a delivery-event log line to the per-agent bridge log. Best-effort.
 */
async function appendChannelDeliveryLog(
  agentId: string,
  entry: {
    path: 'app-server' | HostTransport | 'supervisor' | 'channel' | 'tmux';
    reason?: string;
    caller?: string;
    appServer?: string;
    acp?: string;
    'pty-supervisor'?: string;
    channels?: string;
  },
): Promise<void> {
  try {
    const home = overdeckHomeForSockets();
    const dir = join(home, 'logs');
    await (await import('fs/promises')).mkdir(dir, { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      agentId,
      ...entry,
    });
    await (await import('fs/promises')).appendFile(
      join(dir, `bridge-${agentId}.log`),
      `${line}\n`,
      'utf-8',
    );
  } catch {
    // Non-critical
  }
}

function readSocketTokenSync(agentId: string, filename: string): string | null {
  try {
    const tokenPath = join(overdeckHomeForSockets(), 'agents', agentId, filename);
    if (!existsSync(tokenPath)) return null;
    const token = readFileSync(tokenPath, 'utf-8').trim();
    return token || null;
  } catch {
    return null;
  }
}

function readAppServerTokenSync(agentId: string): string | null {
  return readSocketTokenSync(agentId, 'appserver-token');
}

function readHostTokenSync(agentId: string, transport: HostTransport): string | null {
  return readSocketTokenSync(agentId, hostTokenFile(transport));
}

/**
 * A non-2xx RESPONSE from a protocol host. The host answered, so the outcome
 * is definitive: for a keyed supervisor request a 502 means the injection
 * failed and was purged and the key was never recorded — unlike a lost
 * response, this is safe to fall back from.
 */
export class SocketPostStatusError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'SocketPostStatusError';
    this.status = status;
  }
}

/**
 * Thrown when a keyed delivery's outcome is UNKNOWN: the keyed supervisor
 * request was sent but no response came back (timeout, reset, dropped
 * connection), so the injection may have completed. Crossing to the tmux
 * tier with the same key would risk a second visible delivery, because the
 * supervisor and tmux keep INDEPENDENT dedup stores. The caller's recovery
 * must retry the same key at the same tier — the supervisor's in-flight
 * reservation and delivered set deduplicate the retry (PAN-2997 cycle 8).
 */
export class AmbiguousKeyedDeliveryError extends Error {
  constructor(agentId: string, caller: string, reason: string) {
    super(
      `MessageDeliveryFailed: ambiguous keyed delivery for ${agentId} (${caller}): ${reason} — ` +
      'the supervisor may have completed the injection; NOT crossing to the tmux tier with the same key',
    );
    this.name = 'AmbiguousKeyedDeliveryError';
  }
}

/**
 * Pure, exported for tests (PAN-1837): classify a keyed supervisor POST
 * failure. Connect-phase errors (refused / socket path gone / permission)
 * fire before any bytes reach the supervisor, so the injection definitively
 * did NOT happen — a stale socket file left by a crashed supervisor refuses
 * every connection forever, and treating that as ambiguous strands keyed
 * deliveries permanently. A received non-2xx means the supervisor answered
 * and recorded no key. Everything else (timeout, reset mid-response) is
 * genuinely ambiguous.
 */
export function keyedSupervisorFailureKind(err: unknown): 'connect-failed' | 'status' | 'ambiguous' {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'EACCES') return 'connect-failed';
  if (err instanceof SocketPostStatusError) return 'status';
  return 'ambiguous';
}

/**
 * POST a JSON body to a Unix-domain socket using node:net + a hand-rolled
 * minimal HTTP/1.1 request. Resolves on a 200-class response, rejects on any
 * error including socket-not-found, connection refused, an optional client
 * timeout, or non-2xx status. Kept tiny on purpose because this is a hot path
 * and these local protocol hosts need only a narrow HTTP client.
 */
async function postUnixSocketJson(
  socketPath: string,
  body: unknown,
  timeoutMs: number | undefined,
  token: string,
  tokenHeader: string = BRIDGE_TOKEN_HEADER,
): Promise<{ status: number; body: string }> {
  const payload = JSON.stringify(body);

  return new Promise((resolveCall, reject) => {
    // Settle exactly once. Without this guard a late idle-timeout or
    // post-response socket error could reject after the response already
    // resolved the promise.
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const clearClientTimeout = () => {
      if (timeout) clearTimeout(timeout);
      timeout = undefined;
    };
    const finishOk = (value: { status: number; body: string }) => {
      if (settled) return;
      settled = true;
      clearClientTimeout();
      resolveCall(value);
    };
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearClientTimeout();
      reject(err);
    };

    const req = httpRequest(
      {
        socketPath,
        path: '/',
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          [tokenHeader]: token,
        },
      },
      (res) => {
        let responseBody = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          responseBody += chunk;
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) {
            finishOk({ status, body: responseBody });
            return;
          }
          finishErr(new SocketPostStatusError(status, `socket POST: status ${status}: ${responseBody}`));
        });
      },
    );

    if (timeoutMs !== undefined) {
      timeout = setTimeout(() => {
        req.destroy(new Error('socket POST timeout'));
      }, timeoutMs);
      timeout.unref?.();
    }
    req.on('error', (err: Error) => {
      finishErr(err);
    });
    req.write(payload);
    req.end();
  });
}

/**
 * Single delivery primitive for orchestrator-to-work-agent messages. Auto mode
 * tries persistent protocol hosts, the PTY supervisor socket, legacy Channels
 * MCP, then tmux. Explicit socket methods and ACP targets are strict: ACP prompts
 * cannot fall back to terminal injection because only session/prompt reaches the agent.
 */
export async function deliverAgentMessage(
  agentId: string,
  message: string,
  caller: string = 'unknown',
  deliveryMethod?: 'auto' | 'supervisor' | 'channels' | 'tmux',
  opts: DeliverAgentMessageOptions = {},
): Promise<DeliveryResult> {
  const normalizedId = normalizeAgentId(agentId);
  const dedupKey = opts.dedupKey;
  const steer = opts.submit === 'steer';
  if (steer && dedupKey !== undefined) {
    throw new Error(`MessageDeliveryFailed: keyed delivery cannot steer (${normalizedId}, ${caller})`);
  }
  const steerUnsupported = (path: DeliveryResult['path']): DeliveryResult =>
    ({ ok: false, path, failure: `steer-unsupported: ${path}` });
  // Default deliveries keep the exact pre-steer call shape (NFR-3).
  const pasteAndSubmit = () => (steer
    ? sendKeys(normalizedId, message, undefined, { submit: 'steer' })
    : sendKeys(normalizedId, message));
  const steeredResult = steer ? { steered: true } : {};

  let channelsEnabled = false;
  let resolvedMethod = deliveryMethod;
  let state: AgentState | null = null;
  try {
    state = getAgentState(normalizedId);
    channelsEnabled = Boolean(state?.channelsEnabled);
    // A persisted deliveryMethod is a launch-time hint, not a per-call
    // transport opt-in: state can project 'supervisor' for an agent with no
    // live PTY supervisor (codex app-server launches stamped
    // supervisorEnabled=true while the launcher never wrapped; a crash-resume
    // can lose the socket, PAN-3257). Route a state-derived 'supervisor'
    // through the resilient cascade so delivery falls through to the
    // app-server/channels/tmux tiers instead of throwing socket-missing with
    // no fallback — the failure mode that stalled the PAN-3743 review loop
    // when the inspect verdict could not reach the work agent. Only an
    // explicit caller argument keeps the strict PAN-1769 supervisor contract.
    resolvedMethod ??= resilientDeliveryMethod(state?.deliveryMethod) ?? 'auto';
  } catch {
    resolvedMethod ??= 'auto';
  }

  // PAN-3917 FR-17: every prompt is role-checked and idempotent, on both
  // backends. On Herdr the whole delivery is `backend.prompt`; on tmux only the
  // guard is new — the PTY supervisor cascade below is unchanged. The target's
  // tokens come from the agent state already read above, and the Herdr adapter
  // is imported only on a Herdr host (it must not be a module-load dependency
  // of the delivery door).
  const messageId = opts.messageId ?? randomUUID();
  const targetTokens = tokensFromLaunchMetadata(state);
  // The SENDER's own tokens, looked up from ITS agent id — never the target's.
  const sender = opts.sender
    ?? senderFromEnv(process.env, (senderId) => tokensFromLaunchMetadata(getAgentState(senderId)));
  // A harness reached through its own host process (codex app-server, ACP /
  // opencode) is never prompted through Herdr. Herdr detects the codex process
  // UNDER the app-server host, and `agent.prompt` then types the message into
  // the pane, where the host's stdin reader treats every line as its own
  // message — the PAN-3705 kickoff arrived as 97 one-line threads that way.
  // Their socket tiers below are the only correct door.
  const herdrAgent = !(await isHostBackedTarget(await targetHarness(normalizedId, state))) && (await deliveryBackendName()) === 'herdr'
    ? await (await import('../terminal-backends/herdr.js')).findHerdrAgent(normalizedId)
    : null;
  if (herdrAgent) {
    const { herdrBackend } = await import('../terminal-backends/herdr.js');
    // A Herdr THROW is a delivery failure; a returned `unsupported` is not — a
    // pane-bound agent has no Herdr agent record to prompt (PAN-3917 W12), so it
    // falls through to the harness's own transport below, guard included.
    let result: PromptResult;
    try {
      result = await Effect.runPromise(
        herdrBackend.prompt({ paneId: herdrAgent.paneId }, message, { messageId, sender, ...(steer ? { submit: 'steer' as const } : {}) }),
      );
    } catch (err: unknown) {
      return { ok: false, path: 'herdr', failure: err instanceof Error ? err.message : String(err) };
    }
    if (isPromptRefused(result)) return { ok: false, path: 'herdr', failure: await describeHerdrRefusal(result.reason, herdrAgent.paneId) };
    if (isPromptDropped(result)) {
      return { ok: true, path: 'herdr', deduplicated: true, failure: `dropped: ${result.reason}` };
    }
    if (!isUnsupported(result)) return { ok: true, path: 'herdr', ...steeredResult };
  }
  // Not a Herdr agent, one Herdr cannot prompt, or a tmux host: same cascade, same guard.
  const guard = checkPrompt({ targetId: normalizedId, targetTokens, sender, messageId });
  if ('refused' in guard) return { ok: false, path: 'tmux', failure: `refused: ${guard.reason}` };
  if ('dropped' in guard) {
    return { ok: true, path: 'tmux', deduplicated: true, failure: `dropped: ${guard.reason}` };
  }

  const hostTransport = hostTransportFor(state?.harness);
  const isHostTarget = hostTransport !== null;
  if (hostTransport && resolvedMethod !== 'auto') {
    const name = hostDisplayName(hostTransport);
    throw new Error(
      `MessageDeliveryFailed: ${name} delivery failed for ${normalizedId} (${caller}): ${name} requires authenticated host RPC delivery`,
    );
  }

  let preparedKimiMessage = opts.preparedKimiContext;
  if (preparedKimiMessage && preparedKimiMessage.message !== message) {
    throw new Error(`Managed Kimi message blocked for ${normalizedId}: prepared envelope does not match the delivered message.`);
  }
  const kimiContext = state?.harness === 'kimi-code' && state.workspace
    ? { workspace: state.workspace }
    : opts.kimiContext;
  if (kimiContext && !preparedKimiMessage) {
    preparedKimiMessage = await prepareKimiMessage(normalizedId, kimiContext.workspace, message, {
      sessionId: kimiContext.sessionId,
    });
    message = preparedKimiMessage.message;
  }
  const completeDelivery = (result: DeliveryResult): DeliveryResult => {
    if (result.ok && !result.deduplicated && preparedKimiMessage) {
      markKimiContextDelivered(normalizedId, preparedKimiMessage);
    }
    return result;
  };

  // Keyed deliveries take a dedicated, narrower cascade: only the tiers whose
  // crash-independent component enforces the key across the complete side
  // effect. Everything below this branch is the unkeyed cascade.
  if (dedupKey !== undefined) {
    return completeDelivery(await deliverKeyedAgentMessage(normalizedId, message, caller, resolvedMethod ?? 'auto', hostTransport, dedupKey, state?.harness));
  }

  if (resolvedMethod === 'tmux') {
    await assertTmuxTargetCanReceive(normalizedId, caller);
    await Effect.runPromise(pasteAndSubmit());
    return completeDelivery({ ok: true, path: 'tmux', ...steeredResult });
  }

  let appServerFailure: string | undefined;
  if (resolvedMethod === 'auto' && !isHostTarget) {
    const appServerSocketPath = join(overdeckHomeForSockets(), 'sockets', `appserver-${normalizedId}.sock`);
    if (existsSync(appServerSocketPath)) {
      // Codex app-server steer is PAN-4303; never deliver a steer as a plain turn.
      if (steer) return steerUnsupported('app-server');
      const appServerToken = readAppServerTokenSync(normalizedId);
      if (!appServerToken) {
        appServerFailure = 'appserver-token-missing';
      } else {
        try {
          const appServerBody: Record<string, unknown> = { op: 'message', content: message, meta: { caller } };
          if (state?.model) appServerBody.model = state.model;
          await postUnixSocketJson(
            appServerSocketPath,
            appServerBody,
            8_000,
            appServerToken,
          );
          await appendChannelDeliveryLog(normalizedId, { path: 'app-server', caller });
          return completeDelivery({ ok: true, path: 'app-server' });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          appServerFailure = `socket-post-failed: ${reason}`;
        }
      }
    }
  }

  let hostFailure: string | undefined;
  if (resolvedMethod === 'auto') {
    // A conversation id has no agent state, so its transport comes from whichever
    // host socket exists: ACP first, then Prime Agent.
    const socketHome = overdeckHomeForSockets();
    const transport = hostTransport
      ?? (existsSync(hostSocketPath(normalizedId, 'acp', socketHome)) ? 'acp'
        : existsSync(hostSocketPath(normalizedId, 'prime-agent', socketHome)) ? 'prime-agent'
          : null);
    if (transport) {
      if (steer) return steerUnsupported(transport);
      const socketPath = hostSocketPath(normalizedId, transport, socketHome);
      const hostToken = readHostTokenSync(normalizedId, transport);
      if (!existsSync(socketPath)) {
        hostFailure = 'socket-missing';
      } else if (!hostToken) {
        hostFailure = `${hostTokenFile(transport)}-missing`;
      } else {
        try {
          // The host acknowledges queue acceptance rather than model-turn
          // completion, so this bounds a wedged local host without constraining
          // how long the provider may take to finish the queued turn.
          await postUnixSocketJson(
            socketPath,
            { op: 'message', content: message, meta: { caller } },
            8_000,
            hostToken,
          );
          await appendChannelDeliveryLog(normalizedId, { path: transport, caller });
          return completeDelivery({ ok: true, path: transport });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          hostFailure = `socket-post-failed: ${reason}`;
        }
      }

      // Host-backed prompts only enter the agent through the host RPC socket.
      // Terminal fallbacks can accept pasted text while bypassing the session
      // entirely, so a host transport failure must remain a loud failure.
      await appendChannelDeliveryLog(normalizedId, {
        path: transport,
        reason: hostFailure,
        caller,
      });
      throw new Error(
        `MessageDeliveryFailed: ${hostDisplayName(transport)} delivery failed for ${normalizedId} (${caller}): ${hostFailure}`,
      );
    }
  }

  let supervisorFailure: string | undefined;
  if (resolvedMethod === 'auto' || resolvedMethod === 'supervisor') {
    const supervisorSocketPath = join(overdeckHomeForSockets(), 'sockets', `pty-${normalizedId}.sock`);
    const ptyToken = await readPtyToken(normalizedId);
    supervisorFailure = !existsSync(supervisorSocketPath) ? 'socket-missing' : !ptyToken ? 'pty-token-missing' : undefined;
    // PAN-7057: typed characters would answer a permission prompt; the tmux tier below refuses one too.
    if (!supervisorFailure && await tmuxPermissionPromptOnScreen(normalizedId)) supervisorFailure = 'permission-prompt';
    if (ptyToken && !supervisorFailure) {
      try {
        // The client deadline must remain above the supervisor's payload-aware
        // worst-case injection budget. Abandoning the POST mid-injection would
        // fire the tmux fallback while the supervisor is still writing and
        // re-create the duplicate-writer race PAN-1769 fixed.
        const supervisorResponse = await postUnixSocketJson(
          supervisorSocketPath,
          { content: message, meta: { caller }, ...(steer ? { submit: 'steer' } : {}) },
          supervisorInjectionBudgetMs(message.length) + SUPERVISOR_CLIENT_MARGIN_MS,
          ptyToken,
          PTY_TOKEN_HEADER,
        );
        await appendChannelDeliveryLog(normalizedId, { path: 'supervisor', caller });
        if (!steer) return completeDelivery({ ok: true, path: 'supervisor' });
        // PAN-4292 D9: a supervisor that predates steer ignores `submit` and presses Enter.
        return completeDelivery(isSupervisorSteerAck(supervisorResponse.body)
          ? { ok: true, path: 'supervisor', steered: true }
          : { ok: true, path: 'supervisor', steered: false, failure: SUPERVISOR_PREDATES_STEER });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        supervisorFailure = `socket-post-failed: ${reason}`;
      }
    }

    if (resolvedMethod === 'supervisor') {
      throw new Error(`MessageDeliveryFailed: PTY supervisor delivery failed for ${normalizedId} (${caller}): ${supervisorFailure}`);
    }
  }

  if (resolvedMethod === 'auto' || resolvedMethod === 'channels') {
    let channelFailure: string | undefined;
    const socketPath = join(overdeckHomeForSockets(), 'sockets', `agent-${normalizedId}.sock`);
    if (!channelsEnabled) {
      channelFailure = 'channels-disabled';
    } else if (!existsSync(socketPath)) {
      channelFailure = 'socket-missing';
    } else if (steer) {
      return steerUnsupported('channels');
    } else {
      const bridgeToken = readBridgeToken(normalizedId);
      if (!bridgeToken) {
        channelFailure = 'bridge-token-missing';
      } else {
        try {
          await postUnixSocketJson(
            socketPath,
            { content: message, meta: { caller } },
            2000,
            bridgeToken,
          );
          await appendChannelDeliveryLog(normalizedId, {
            path: 'channel',
            caller,
            ...(supervisorFailure ? { 'pty-supervisor': supervisorFailure } : {}),
          });
          return completeDelivery({ ok: true, path: 'channels' });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          channelFailure = `socket-post-failed: ${reason}`;
        }
      }
    }

    if (resolvedMethod === 'channels') {
      throw new Error(`MessageDeliveryFailed: Channels delivery failed for ${normalizedId} (${caller}): ${channelFailure}`);
    }

    await appendChannelDeliveryLog(normalizedId, {
      path: 'tmux',
      reason: channelFailure,
      caller,
      ...(appServerFailure ? { appServer: appServerFailure } : {}),
      ...(hostFailure ? { acp: hostFailure } : {}),
      ...(supervisorFailure ? { 'pty-supervisor': supervisorFailure } : {}),
      ...(channelFailure ? { channels: channelFailure } : {}),
    });
    await assertTmuxTargetCanReceive(normalizedId, caller);
    await Effect.runPromise(pasteAndSubmit());
    return completeDelivery({ ok: true, path: 'tmux', failure: channelFailure ?? supervisorFailure, ...steeredResult });
  }

  await assertTmuxTargetCanReceive(normalizedId, caller);
  await Effect.runPromise(pasteAndSubmit());
  return completeDelivery({ ok: true, path: 'tmux', ...steeredResult });
}

/**
 * Keyed delivery cascade (PAN-2997). Only two tiers may carry a keyed
 * message, because only their crash-independent components enforce the key
 * across the COMPLETE visible side effect:
 *
 * - the PTY supervisor reserves the key synchronously (closing the concurrent
 *   same-key race) and completes it only after its single-request
 *   content-plus-Enter injection succeeds; and
 * - the tmux fallback keeps two-phase pending/terminal session markers owned
 *   by the tmux server across paste, settle, and submit.
 *
 * App-server, ACP, and Channels acknowledge receipt without enforcing the
 * key, so they are never used for keyed payloads: a dashboard crash after
 * their side effect but before the caller's acknowledgment would replay the
 * wake. Explicitly requesting one of them with a key is a loud error, not a
 * silent downgrade.
 */
async function deliverKeyedAgentMessage(
  normalizedId: string,
  message: string,
  caller: string,
  resolvedMethod: 'auto' | 'supervisor' | 'channels' | 'tmux',
  hostTransport: HostTransport | null,
  dedupKey: string,
  harness?: string,
): Promise<DeliveryResult> {
  // Tiers that keep no key store refuse; keyed callers retry once unkeyed. PAN-6190: a Codex app-server
  // agent has no PTY supervisor or pane (tiers below fail on tmux); a stale socket of another harness doesn't count.
  const unkeyedOnly = hostTransport ? hostDisplayName(hostTransport)
    : resolvedMethod === 'channels' ? 'Channels'
      : resolvedMethod === 'auto' && (harness ?? 'codex') === 'codex' && existsSync(join(overdeckHomeForSockets(), 'sockets', `appserver-${normalizedId}.sock`)) ? 'Codex app-server' : null;
  if (unkeyedOnly) {
    throw new Error(`MessageDeliveryFailed: keyed delivery failed for ${normalizedId} (${caller}): the ${unkeyedOnly} tier cannot enforce a dedup key`);
  }
  // PAN-7057: both keyed tiers type before they look, and a retry of the key must stay with its tier, so refuse first.
  if (await tmuxPermissionPromptOnScreen(normalizedId)) throw new Error(`MessageDeliveryFailed: a permission prompt is on screen for ${normalizedId} (${caller})`);
  if (resolvedMethod === 'tmux') {
    return deliverKeyedViaTmux(normalizedId, message, caller, dedupKey);
  }

  let supervisorFailure: string | undefined;
  const supervisorSocketPath = join(overdeckHomeForSockets(), 'sockets', `pty-${normalizedId}.sock`);
  const ptyToken = await readPtyToken(normalizedId);
  supervisorFailure = !existsSync(supervisorSocketPath) ? 'socket-missing' : !ptyToken ? 'pty-token-missing' : undefined;
  if (ptyToken && !supervisorFailure) {
    try {
      // The client deadline must remain above the supervisor's payload-aware
      // worst-case injection budget. Abandoning the POST mid-injection would
      // fire the tmux fallback while the supervisor is still writing and
      // re-create the duplicate-writer race PAN-1769 fixed.
      const supervisorResponse = await postUnixSocketJson(
        supervisorSocketPath,
        { content: message, meta: { caller }, dedupKey },
        supervisorInjectionBudgetMs(message.length) + SUPERVISOR_CLIENT_MARGIN_MS,
        ptyToken,
        PTY_TOKEN_HEADER,
      );
      await appendChannelDeliveryLog(normalizedId, { path: 'supervisor', caller });
      let deduplicated = false;
      try {
        deduplicated = (JSON.parse(supervisorResponse.body) as { deduplicated?: boolean }).deduplicated === true;
      } catch {
        // Legacy supervisor build without dedup support — treat as delivered.
      }
      return { ok: true, path: 'supervisor', deduplicated };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const kind = keyedSupervisorFailureKind(err);
      if (kind === 'ambiguous') {
        // AMBIGUOUS (cycle 8): the request was sent but no response came back,
        // so the supervisor may have completed the injection. The tmux tier
        // keeps an INDEPENDENT key store, so crossing to it with the same key
        // could submit a second visible wake. Stay with the same delivery
        // owner: the caller's recovery retries the same key at the supervisor,
        // whose in-flight reservation/delivered set deduplicates the retry.
        throw new AmbiguousKeyedDeliveryError(normalizedId, caller, reason);
      }
      supervisorFailure = `${kind === 'connect-failed' ? 'socket-connect-failed' : 'socket-post-failed'}: ${reason}`;
    }
  }

  if (resolvedMethod === 'supervisor') {
    throw new Error(`MessageDeliveryFailed: PTY supervisor delivery failed for ${normalizedId} (${caller}): ${supervisorFailure}`);
  }

  await appendChannelDeliveryLog(normalizedId, { path: 'tmux', reason: supervisorFailure, caller });
  const result = await deliverKeyedViaTmux(normalizedId, message, caller, dedupKey);
  return { ...result, failure: supervisorFailure };
}

/**
 * Keyed tmux delivery: paste under the two-phase marker protocol, then
 * complete the submit. Pending claims carry a strictly-read payload state:
 * unverified requires active-composer proof, while enter-attempted preserves
 * no-repaste rollback recovery. Unset legacy/unknown states fail closed. A
 * terminal marker suppresses the replay entirely.
 */
async function deliverKeyedViaTmux(
  normalizedId: string,
  message: string,
  caller: string,
  dedupKey: string,
): Promise<DeliveryResult> {
  await assertTmuxTargetCanReceive(normalizedId, caller);
  const phase = await sendKeysDedup(normalizedId, message, dedupKey, caller);
  if (phase !== 'deduplicated') {
    await completeKeyedSubmit(normalizedId, dedupKey);
  }
  return { ok: true, path: 'tmux', deduplicated: phase === 'deduplicated' };
}

/**
 * PAN-2228: loud failure semantics for the tmux tier. `tmux send-keys` into a
 * session whose pane process has EXITED (a remain-on-exit corpse) succeeds at the
 * tmux level while the message lands nowhere — the zombie-kickoff failure mode
 * (PAN-2179): callers saw ok:true, treated feedback as delivered, and the issue
 * silently stalled. Verify a live pane BEFORE pasting, and throw the same
 * MessageDeliveryFailed shape the strict socket methods use so every caller's
 * existing failure path fires instead of a false success.
 */
async function assertTmuxTargetCanReceive(normalizedId: string, caller: string): Promise<void> {
  const alive = await Effect.runPromise(sessionExists(normalizedId)); // tmux tier only, not an agent check (PAN-5652)
  if (!alive) return failMissingTmuxTargetOnHerdr(normalizedId, caller, deliveryBackendName); // a tmux host returns: send-keys fails loudly on its own
  const paneDead = await Effect.runPromise(isPaneDead(normalizedId));
  if (paneDead) {
    throw new Error(`MessageDeliveryFailed: tmux delivery failed for ${normalizedId} (${caller}): pane-dead (session alive but the harness process has exited)`);
  }
}

// 3s was too tight on hosts where SessionStart hooks (memory RAG injection,
// Subspace + Overdeck both) delay the first transcript flush past the window —
// kickoff confirmation then killed healthy agents whose user record landed
// seconds later (observed 2026-07-29, macOS). The wait returns as soon as the
// record appears, so a generous ceiling adds no latency on the happy path.
const RESUME_TRANSCRIPT_CONFIRM_TIMEOUT_MS = 30_000;
const RESUME_TRANSCRIPT_CONFIRM_INTERVAL_MS = 100;

/**
 * Once a poll first sees a real assistant turn with no main-transcript match, that
 * turn is ambiguous: it may be the operator's own confirmed turn, or the agent's
 * reaction to an unrelated background subagent's `<task-notification>` wake. Hold
 * off calling it `{kind:'main'}` for this long so a sidechain record written a
 * moment later still wins (PAN-4247).
 */
const ASSISTANT_ONLY_SETTLE_MS = 3_000;

/** Where a delivered message was confirmed to have landed. */
export type TranscriptLanding =
  | { kind: 'main' }
  | { kind: 'subagent'; agentId: string; description: string }
  | { kind: 'none' };

async function waitForTranscriptMessageLanding(
  workspace: string,
  sessionId: string,
  before: TranscriptUserRecordSnapshot,
  message: string,
  probe: typeof probeTranscriptSince,
  sidechainOffsets: ReadonlyMap<string, number> = new Map(),
  probeSidechains: typeof probeSidechainsSince = probeSidechainsSince,
  timeoutMs = RESUME_TRANSCRIPT_CONFIRM_TIMEOUT_MS,
  intervalMs = RESUME_TRANSCRIPT_CONFIRM_INTERVAL_MS,
): Promise<TranscriptLanding> {
  const deadline = Date.now() + timeoutMs;
  const fromByteOffset = before.readOffset ?? before.fileSize ?? 0;
  let assistantOnlySince: number | null = null;

  async function pollOnce(): Promise<TranscriptLanding | null> {
    const result = await probe(workspace, sessionId, fromByteOffset, message);
    if (result.matchedUserRecord) return { kind: 'main' };

    const sidechainHit = await probeSidechains(before.sessionFile, sidechainOffsets, message);
    if (sidechainHit) return { kind: 'subagent', agentId: sidechainHit.agentId, description: sidechainHit.description };

    if ((result.realAssistantTurnCount ?? 0) > 0) {
      if (assistantOnlySince === null) assistantOnlySince = Date.now();
      if (Date.now() - assistantOnlySince >= ASSISTANT_ONLY_SETTLE_MS) return { kind: 'main' };
    }
    return null;
  }

  do {
    const landing = await pollOnce();
    if (landing) return landing;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  } while (Date.now() < deadline);

  const result = await probe(workspace, sessionId, fromByteOffset, message);
  if (result.matchedUserRecord) return { kind: 'main' };
  const sidechainHit = await probeSidechains(before.sessionFile, sidechainOffsets, message);
  if (sidechainHit) return { kind: 'subagent', agentId: sidechainHit.agentId, description: sidechainHit.description };
  if ((result.realAssistantTurnCount ?? 0) > 0) return { kind: 'main' };
  return { kind: 'none' };
}

export async function deliverMessageWithTranscriptConfirmation(args: {
  agentId: string;
  workspace: string;
  sessionId: string;
  message: string;
  caller: string;
  deliveryMethod?: 'auto' | 'supervisor' | 'channels' | 'tmux';
  /** PAN-4292: `steer` presses the send-now chord on every delivery attempt. */
  submit?: SubmitMode;
  sender?: PromptSender;
  timeoutMs?: number;
  intervalMs?: number;
  deliver?: typeof deliverAgentMessage;
  snapshot?: typeof captureTranscriptUserRecordSnapshot;
  probe?: typeof probeTranscriptSince;
  probeSidechains?: typeof probeSidechainsSince;
  captureOffsets?: typeof captureSidechainOffsets;
}): Promise<{ delivered: boolean; attempts: number; landing: TranscriptLanding; lastDelivery?: DeliveryResult }> {
  const snapshot = args.snapshot ?? captureTranscriptUserRecordSnapshot;
  const probe = args.probe ?? probeTranscriptSince;
  const probeSidechains = args.probeSidechains ?? probeSidechainsSince;
  const captureOffsets = args.captureOffsets ?? captureSidechainOffsets;
  const deliver = args.deliver ?? deliverAgentMessage;
  const before = await snapshot(args.workspace, args.sessionId);
  const sidechainOffsets = await captureOffsets(before.sessionFile);
  let lastDelivery: DeliveryResult | undefined;
  let landing: TranscriptLanding = { kind: 'none' };
  const { submit, sender } = args;
  const options = submit || sender ? [{ ...(submit ? { submit } : {}), ...(sender ? { sender } : {}) }] as const : [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    lastDelivery = await deliver(args.agentId, args.message, args.caller, args.deliveryMethod, ...options);
    if (textLeftInComposer(lastDelivery.failure)) return { delivered: false, attempts: attempt, landing, lastDelivery }; // PAN-7006: never paste twice
    if (lastDelivery.ok) {
      landing = await waitForTranscriptMessageLanding(
        args.workspace,
        args.sessionId,
        before,
        args.message,
        probe,
        sidechainOffsets,
        probeSidechains,
        args.timeoutMs,
        args.intervalMs,
      );
      if (landing.kind === 'main') {
        return { delivered: true, attempts: attempt, landing, lastDelivery };
      }
      // PAN-4292: a steer is never redelivered; a second chord would interrupt the turn it started.
      if (landing.kind === 'subagent' || args.submit === 'steer') return { delivered: false, attempts: attempt, landing, lastDelivery };
    }
    if (attempt < 2) {
      console.warn(`[${args.caller}] message did not land in ${args.sessionId}; redelivering once.`);
    }
  }

  return { delivered: false, attempts: 2, landing, ...(lastDelivery ? { lastDelivery } : {}) };
}

/** Alias kept for one release; use `deliverMessageWithTranscriptConfirmation`. */
export { deliverMessageWithTranscriptConfirmation as deliverResumeMessageWithTranscriptConfirmation };

export async function deliverInitialPromptWithRetry(
  agentId: string,
  prompt: string,
  caller: string,
  deliveryMethod?: 'auto' | 'supervisor' | 'channels' | 'tmux',
  options: {
    timeoutMs?: number;
    intervalMs?: number;
    settleDelayMs?: number;
    deliver?: typeof deliverAgentMessage;
    snapshot?: typeof captureTranscriptUserRecordSnapshot;
    probe?: typeof probeTranscriptSince;
    getState?: (agentId: string) => Promise<AgentState | null>;
    waitForReady?: typeof waitForPromptReady;
    sessionExists?: (agentId: string) => Promise<boolean>;
  } = {},
): Promise<DeliveryResult> {
  const normalizedId = normalizeAgentId(agentId);
  const deliver = options.deliver ?? deliverAgentMessage;
  const snapshot = options.snapshot ?? captureTranscriptUserRecordSnapshot;
  const probe = options.probe ?? probeTranscriptSince;
  const getState = options.getState ?? (async (id: string) => {
    try {
      return getAgentState(normalizeAgentId(id));
    } catch {
      return null;
    }
  });
  const waitForReady = options.waitForReady ?? waitForPromptReady;
  // "Is the agent's terminal still there?" is a backend question: a live tmux
  // session, or a live Herdr agent of that name. Without the Herdr half, a
  // kickoff on a Herdr host reports SESSION_EXITED_BEFORE_KICKOFF and the
  // spawn path kills a perfectly healthy pane (PAN-3917).
  const sessionExistsForAgent = options.sessionExists ?? (async (id: string) => {
    const normalized = normalizeAgentId(id);
    if (await Effect.runPromise(sessionExists(normalized)).catch(() => false)) return true;
    if ((await deliveryBackendName()) !== 'herdr') return false;
    const { findHerdrAgent } = await import('../terminal-backends/herdr.js');
    return (await findHerdrAgent(normalized)) !== null;
  });

  function promptReadyTimeoutSeconds(): number {
    const raw = process.env.OVERDECK_PROMPT_READY_TIMEOUT_SECONDS;
    if (!raw) return 30;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
  }

  async function resolveTranscriptConfirmationTarget(
    state: AgentState | null,
  ): Promise<{ workspace: string; sessionId: string; before: TranscriptUserRecordSnapshot } | null> {
    if (!state?.workspace || getHarnessBehavior(state.harness).transcriptKind !== 'claude-jsonl') {
      return null;
    }

    const { getLatestSessionId } = await import('./activity.js');
    const sessionId = getLatestSessionId(normalizedId, { getAgentState: () => state }) ?? undefined;
    if (!sessionId) return null;

    return {
      workspace: state.workspace,
      sessionId,
      before: await snapshot(state.workspace, sessionId),
    };
  }

  // PAN-1803: the codex TUI mangles a large pasted kickoff prompt — a multi-
  // thousand-character paste garbles its input and trips its "Create a plan?"
  // mode hint, so the agent never executes. Write the full brief to a file and
  // deliver a SHORT pointer instead (robust regardless of transport — the same
  // pattern that makes file-backed handoffs reliable). Only codex needs this;
  // claude-code/pi line-based input handle the full prompt fine.
  //
  // PAN-2330: keep the workspace-level .pan/kickoff.md owned by the work/strike
  // agent. Review, test, planning, flywheel, and other role prompts can share
  // the same workspace; writing those prompts to .pan/kickoff.md overwrites the
  // work agent's brief and a later resume can make it read the wrong task.
  let deliveredPrompt = prompt;
  let state = await getState(agentId);
  try {
    if (state?.harness && getHarnessBehavior(state.harness).usesCodexHome) {
      const ownsWorkspaceKickoff = state.workspace && (state.role === 'work' || state.role === 'strike');
      const kickoffPath = ownsWorkspaceKickoff
        ? join(state.workspace, '.pan', 'kickoff.md')
        : join(getAgentDir(normalizedId), 'kickoff.md');
      const displayPath = ownsWorkspaceKickoff ? '`.pan/kickoff.md`' : `\`${kickoffPath}\``;
      mkdirSync(dirname(kickoffPath), { recursive: true });
      writeFileSync(kickoffPath, prompt, 'utf-8');
      deliveredPrompt =
        `Your complete task brief has been written to ${displayPath}. `
        + 'Read that file in full now and execute it exactly — it is your full set of work '
        + 'instructions. Begin immediately and keep working autonomously until done; do not '
        + 'wait for further input.';
    }
  } catch {
    // Non-fatal: fall back to delivering the full prompt inline.
  }

  let lastFailure = 'not-attempted';
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let harness: RuntimeName | undefined;
    try {
      state = await getState(agentId);
      harness = state?.harness;
    } catch {
      harness = undefined;
    }
    const readyTimeoutSeconds = promptReadyTimeoutSeconds();
    const ready = await waitForReady(agentId, harness, readyTimeoutSeconds);
    if (!ready) {
      const alive = await sessionExistsForAgent(agentId);
      lastFailure = alive ? await (await import('./ready-timeout-failure.js')).readySignalTimeoutFailureFor(normalizedId) : SESSION_EXITED_BEFORE_KICKOFF;
      const displayName = getHarnessBehavior(harness).displayName;
      console.error(`[${agentId}] ${displayName} did not become ready within ${readyTimeoutSeconds}s (kickoff attempt ${attempt}/2)`);
      if (!alive) break;
      continue;
    }

    const settleDelayMs = options.settleDelayMs ?? 500;
    if (settleDelayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, settleDelayMs));
    }
    try {
      const confirmationTarget = await resolveTranscriptConfirmationTarget(state);
      // Codex app-server agents do not have a PTY supervisor socket. Work-agent
      // state can still project supervisorEnabled=true into the legacy strict
      // `supervisor` method. Resolve the persisted method here before forcing
      // resilient routing; passing undefined would let deliverAgentMessage
      // re-read that strict method and abort the cascade. Initial kickoff and
      // Deacon redelivery use app-server first, then the PTY path used by Codex
      // TUI. Claude Code keeps its strict supervisor contract.
      const kickoffDeliveryMethod = state?.harness === 'codex'
        ? resilientDeliveryMethod(deliveryMethod ?? state.deliveryMethod)
        : deliveryMethod;
      const result = await deliver(agentId, deliveredPrompt, caller, kickoffDeliveryMethod);
      if (result.ok) {
        if (!confirmationTarget) return result;
        const landing = await waitForTranscriptMessageLanding(
          confirmationTarget.workspace,
          confirmationTarget.sessionId,
          confirmationTarget.before,
          deliveredPrompt,
          probe,
          // Initial kickoff has no subagent yet to route into; keep the prior
          // main-transcript-only semantics instead of paying a real sidechain
          // scan on every poll (PAN-4247 W2 kept this caller type-only).
          undefined,
          async () => null,
          options.timeoutMs,
          options.intervalMs,
        );
        if (landing.kind === 'main') return result;
        lastFailure = 'kickoff-not-confirmed';
      } else {
        lastFailure = result.failure ?? `delivery returned ok=false via ${result.path}`;
        if (textLeftInComposer(result.failure)) return result; // PAN-7006: the kickoff sits unsent in the composer; never paste it twice
      }
    } catch (err) {
      lastFailure = err instanceof Error ? err.message : String(err);
    }
    console.error(`[${agentId}] Kickoff delivery attempt ${attempt}/2 failed: ${lastFailure}`);
  }

  return { ok: false, path: 'tmux', failure: lastFailure };
}

export async function deliverAgentPermissionDecision(
  agentId: string,
  requestId: string,
  behavior: 'allow' | 'deny',
): Promise<void> {
  const normalizedId = normalizeAgentId(agentId);

  let state: AgentState | null = null;
  try {
    state = getAgentState(normalizedId);
  } catch {
    state = null;
  }

  if (!state?.channelsEnabled) {
    throw new Error(`agent ${normalizedId} is not using Claude channels`);
  }

  const socketPath = join(overdeckHomeForChannels(), 'sockets', `agent-${normalizedId}.sock`);
  if (!existsSync(socketPath)) {
    throw new Error(`bridge socket missing for ${normalizedId}`);
  }

  const bridgeToken = readBridgeToken(normalizedId);
  if (!bridgeToken) {
    throw new Error(`bridge token missing for ${normalizedId}`);
  }

  await postUnixSocketJson(
    socketPath,
    {
      type: 'permission_response',
      requestId,
      behavior,
    },
    2000,
    bridgeToken,
  );

  await appendChannelDeliveryLog(normalizedId, {
    path: 'channel',
    caller: `permission-response:${requestId}:${behavior}`,
  });
}

/** Update just the delivery method on an agent's state file. */
export async function setAgentDeliveryMethod(
  agentId: string,
  deliveryMethod: 'auto' | 'supervisor' | 'channels' | 'tmux',
): Promise<void> {
  const state = getAgentState(agentId);
  if (!state) return;
  state.deliveryMethod = deliveryMethod;
  await Effect.runPromise(saveAgentState(state));
}
