import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { captureAppServerTransport, protocolCaptureFromEnv, type ProtocolCaptureSink } from '../protocol-capture/capture.js';
import { defaultScrubContext } from '../protocol-capture/scrub.js';
import {
  connectUnixWebSocketTransport,
  createStdioTransport,
  nativeEndpointUrl,
  NATIVE_SOCKET_PATH_MAX_BYTES,
  type AppServerTransport,
} from './app-server-transport.js';
import { compareVersions } from './model-floors.js';
import { withoutGitRepoExecGuard } from '../git-repo-exec-guard.js';
import { versionCall } from '../program-starts.js';
import { ACTIVE_WRITER_RETRY_MS, ACTIVE_WRITER_WAIT_MS } from './thread-open-limits.js';
import type { CodexThreadPermissions } from './thread-permissions.js';

// Re-exported so existing callers of these pure pieces need no import
// change; the definitions live in the `ws`-free leaf module model-floors.ts
// (PAN-4363) so the startup config chain (harness-policy.ts,
// system-prerequisites.ts) can depend on them without pulling in `ws`
// through this module's app-server-transport.js import.
export { CODEX_CLI_INSTALL_COMMAND, CODEX_MODEL_MINIMUM_VERSIONS, codexModelMinimumVersion, compareVersions } from './model-floors.js';

const execFileAsync = promisify(execFile);
const MINIMUM_CODEX_VERSION = '0.144.0';
/**
 * Oldest CLI the native terminal attachment was verified against (PAN-3835):
 * `app-server --listen unix://` plus `resume --remote unix://`. Older CLIs keep
 * the ordinary stdio transport; only attachment is unavailable.
 */
export const MINIMUM_NATIVE_ENDPOINT_CODEX_VERSION = '0.153.4';

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const VERSION_TIMEOUT_MS = 4_000;

export interface AppServerMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: unknown };
}

export interface CodexAppServerManagerOptions {
  codexBinary?: string;
  cwd: string;
  codexHome?: string;
  requestTimeoutMs?: number;
  clientVersion?: string;
  spawnProcess?: (args: readonly string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
  readVersion?: () => Promise<string>;
  /**
   * PAN-3835: listen on this private Unix socket (WebSocket framing) instead of
   * stdio, so the native Codex TUI can attach to the same app-server. Opt-in:
   * only conversation hosts pass it. Falls back to stdio, with a reason, when
   * the CLI is too old, the path is too long, or the socket never accepts.
   */
  nativeSocketPath?: string;
  /**
   * Start the app-server without a console window on Windows, for a caller that has no console
   * itself. The host in a pane does not ask for it: its child shares the console of the pane.
   */
  hideWindow?: boolean;
  /** The system that decides about the native endpoint (test seam; defaults to this one). */
  platform?: NodeJS.Platform;
  /** Test seam for the native connection. */
  connectNative?: (socketPath: string) => Promise<AppServerTransport>;
  /** Test seam for the orphaned-server check around `app.pid`. */
  processOps?: NativeProcessOps;
  /**
   * PAN-4563: record every frame to a protocol fixture. Defaults to the sink
   * `OVERDECK_PROTOCOL_CAPTURE_DIR` enables; unset means no capture.
   */
  protocolCapture?: ProtocolCaptureSink;
}

/** Process and file operations the native endpoint's orphan check uses. */
export interface NativeProcessOps {
  readText(path: string): Promise<string | undefined>;
  writeText(path: string, text: string): Promise<void>;
  isAlive(pid: number): boolean;
  /** The process command line with NULs as spaces, or undefined when unreadable. */
  readCmdline(pid: number): Promise<string | undefined>;
  kill(pid: number, signal: NodeJS.Signals): void;
  sleep(ms: number): Promise<void>;
}

const ORPHAN_TERM_GRACE_MS = 5_000;
const ORPHAN_POLL_MS = 100;

/** `app.pid` beside the socket: the pid of the app-server serving it. */
function nativePidPath(socketPath: string): string {
  return join(dirname(socketPath), 'app.pid');
}

const defaultProcessOps: NativeProcessOps = {
  readText: path => readFile(path, 'utf-8').catch(() => undefined),
  writeText: (path, text) => writeFile(path, text, { mode: 0o600 }),
  isAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
  readCmdline: pid => readFile(`/proc/${pid}/cmdline`, 'utf-8').then(text => text.replace(/\0/g, ' ').trim(), () => undefined),
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  },
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

export type NativeEndpointUnavailableReason =
  | 'not-requested'
  /** Windows: Node cannot open the Unix socket there (PAN-8322). */
  | 'unsupported-platform'
  | 'cli-unsupported'
  | 'socket-path-too-long'
  | 'connect-failed'
  /** The app-server behind a live native endpoint exited. */
  | 'exited';

export interface CodexAppServerTransportInfo {
  kind: 'stdio' | 'unix';
  /** `unix://<path>` when the native endpoint is live. */
  endpoint?: string;
  unavailableReason?: NativeEndpointUnavailableReason;
  cliVersion?: string;
}

export type ThreadScope = 'owner' | 'descendant' | 'foreign' | 'unknown';

export interface ThreadOptions {
  model: string;
  cwd?: string;
  /**
   * PAN-5567: sent as `approvalPolicy`, `sandbox` and `approvalsReviewer`. Omitted, Codex uses
   * `config.toml` for a new thread and the thread's stored settings on resume.
   */
  permissions?: CodexThreadPermissions;
  developerInstructions?: string;
}

export interface TurnOptions {
  model?: string;
  effort?: string;
}

export interface CodexAppServerState {
  state: 'starting' | 'ready' | 'idle' | 'running' | 'error' | 'closed';
  threadId?: string;
  activeTurnId?: string;
  /** PAN-4563: the owner's last turn outcome, from `turn/completed` `turn.status`. */
  lastTurnStatus?: 'completed' | 'interrupted' | 'failed';
}

interface PendingRequest {
  method: string;
  timeout: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class CodexAppServerManager extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | undefined;
  private transport: AppServerTransport | undefined;
  private nextRequestId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private sessionState: CodexAppServerState = { state: 'starting' };
  private transportInfo: CodexAppServerTransportInfo = { kind: 'stdio', unavailableReason: 'not-requested' };
  /** True while this manager's own thread/start is in flight and no thread is pinned yet. */
  private startingOwnThread = false;
  /** A native child being torn down for the stdio fallback; its exit is not the runtime's. */
  private nativeFallbackChild: ChildProcessWithoutNullStreams | undefined;
  private exitEmitted = false;
  private readonly descendantThreads = new Set<string>();
  private readonly foreignThreads = new Set<string>();

  private readonly processOps: NativeProcessOps;
  private readonly capture: ProtocolCaptureSink | undefined;

  constructor(private readonly options: CodexAppServerManagerOptions) {
    super();
    this.processOps = options.processOps ?? defaultProcessOps;
    this.capture = options.protocolCapture ?? protocolCaptureFromEnv(process.env, {
      harness: 'codex-app-server',
      scrub: defaultScrubContext({ cwd: options.cwd, codexHome: options.codexHome, overdeckHome: process.env.OVERDECK_HOME, home: homedir() }),
    });
  }

  async start(): Promise<void> {
    if (this.child) return;
    const installed = await this.assertSupportedVersion();
    this.capture?.setHeader({ cliVersion: installed });
    const nativeSocketPath = this.options.nativeSocketPath;
    let fallbackReason: NativeEndpointUnavailableReason | undefined = nativeSocketPath ? undefined : 'not-requested';
    if (nativeSocketPath && (this.options.platform ?? process.platform) === 'win32') {
      fallbackReason = 'unsupported-platform';
    } else if (nativeSocketPath && compareVersions(installed, MINIMUM_NATIVE_ENDPOINT_CODEX_VERSION) < 0) {
      fallbackReason = 'cli-unsupported';
    } else if (nativeSocketPath && Buffer.byteLength(nativeSocketPath, 'utf-8') > NATIVE_SOCKET_PATH_MAX_BYTES) {
      fallbackReason = 'socket-path-too-long';
    }

    if (nativeSocketPath && !fallbackReason) {
      if (await this.startNative(nativeSocketPath)) {
        this.transportInfo = { kind: 'unix', endpoint: nativeEndpointUrl(nativeSocketPath), cliVersion: installed };
      } else {
        fallbackReason = 'connect-failed';
      }
    }
    if (!this.transport) {
      const child = this.spawnChild(['app-server']);
      this.useTransport(createStdioTransport(child.stdout, child.stdin), { stopOnClose: false });
      this.transportInfo = { kind: 'stdio', cliVersion: installed, ...(fallbackReason ? { unavailableReason: fallbackReason } : {}) };
    }

    await this.request('initialize', {
      clientInfo: {
        name: 'overdeck',
        title: 'Overdeck',
        version: this.options.clientVersion ?? '0.0.0',
      },
      capabilities: { experimentalApi: true },
    });
    this.notify('initialized');
    this.sessionState = { ...this.sessionState, state: 'ready' };
  }

  getState(): Readonly<CodexAppServerState> {
    return { ...this.sessionState };
  }

  getTransportInfo(): Readonly<CodexAppServerTransportInfo> {
    return { ...this.transportInfo };
  }

  async startThread(options: ThreadOptions): Promise<unknown> {
    this.startingOwnThread = !this.sessionState.threadId;
    try {
      const result = await this.request('thread/start', this.buildThreadParams(options));
      this.applyThreadResult(result);
      return result;
    } finally {
      this.startingOwnThread = false;
    }
  }

  /**
   * PAN-5852 D-22: open this client's owner thread as a fork of `source.threadId`
   * through `source.lastTurnId` (inclusive). The source rollout must be readable from
   * this app-server's CODEX_HOME; the host stages it there first.
   */
  async forkThread(options: ThreadOptions, source: { threadId: string; lastTurnId: string }): Promise<unknown> {
    this.startingOwnThread = !this.sessionState.threadId;
    try {
      const result = await this.request('thread/fork', { ...this.buildThreadParams(options), threadId: source.threadId, lastTurnId: source.lastTurnId });
      this.applyThreadResult(result);
      return result;
    } finally {
      this.startingOwnThread = false;
    }
  }

  /**
   * Resume `threadId`. `strict` never substitutes a fresh thread: the native
   * terminal must attach to the conversation's own thread or not at all.
   * `waitUntil` is when waiting for another process ends, for a caller that
   * has waited already.
   */
  async resumeThread(threadId: string, options: ThreadOptions, resumeOptions: { strict?: boolean; waitUntil?: number } = {}): Promise<unknown> {
    const waitUntil = resumeOptions.waitUntil ?? Date.now() + ACTIVE_WRITER_WAIT_MS;
    for (;;) {
      try {
        const result = await this.request('thread/resume', { ...this.buildThreadParams(options), threadId });
        this.applyThreadResult(result);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const activeWriter = isActiveWriterResumeError(message);
        // PAN-8349: after a quick stop and start the old process still holds the thread for a moment.
        // Waiting cannot help when this app-server holds it itself.
        if (activeWriter && this.sessionState.threadId !== threadId && Date.now() < waitUntil) {
          await new Promise(resolve => setTimeout(resolve, ACTIVE_WRITER_RETRY_MS));
          continue;
        }
        if (resumeOptions.strict) throw error;
        if (activeWriter) {
          // The thread is still open in this same app-server (a live host being
          // re-prompted for the next review cycle), or another process did not
          // let go of it in time. codex refuses a second writer, and dropping
          // the prompt here stranded the PAN-3705 reviewer: a fresh thread
          // loses the old context but keeps the message.
          this.emit('warning', `thread/resume refused for ${threadId} (active writer); starting a fresh thread.`);
          return this.startThread(options);
        }
        if (!isMissingThreadResumeError(message)) throw error;
        this.emit('warning', `thread/resume could not find ${threadId}; starting a fresh thread.`);
        return this.startThread(options);
      }
    }
  }

  startTurn(text: string, options: TurnOptions = {}): Promise<unknown> {
    if (!this.sessionState.threadId) throw new Error('Cannot start a turn before a thread is active.');
    return this.request('turn/start', {
      threadId: this.sessionState.threadId,
      input: [{ type: 'text', text, text_elements: [] }],
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
    });
  }

  /**
   * PAN-7429: start a turn that sends no input, so Codex answers the messages
   * already in the thread. Codex refuses it while a turn is active, and writes
   * `trigger` to the rollout's `task_started.turn_attribution.turn_trigger`.
   */
  continueThread(trigger: string, options: TurnOptions = {}): Promise<unknown> {
    if (!this.sessionState.threadId) throw new Error('Cannot continue a thread before a thread is active.');
    return this.request('turn/start', {
      threadId: this.sessionState.threadId,
      input: [],
      turnTrigger: trigger,
      ...(options.effort ? { effort: options.effort } : {}),
    });
  }

  interruptTurn(): Promise<unknown> {
    if (!this.sessionState.threadId || !this.sessionState.activeTurnId) {
      throw new Error('Cannot interrupt without an active turn.');
    }
    return this.request('turn/interrupt', {
      threadId: this.sessionState.threadId,
      turnId: this.sessionState.activeTurnId,
    });
  }

  readThread(threadId = this.sessionState.threadId): Promise<unknown> {
    if (!threadId) throw new Error('Cannot read a thread before a thread is active.');
    return this.request('thread/read', { threadId, includeTurns: true });
  }

  /** PAN-5852 D-10: replace the owner thread's history with the prefix before one turn (files are untouched). */
  revertThread(beforeTurnId: string): Promise<unknown> {
    const threadId = this.sessionState.threadId;
    if (!threadId) throw new Error('Cannot revert a thread before a thread is active.');
    return this.request('thread/revert', { threadId, beforeTurnId });
  }

  /**
   * Read-only capability check. Never resumes or forks a child as a side
   * effect. Only a thread classified as a descendant of the owner accepts
   * input (PAN-3835 classification): the owner, a foreign thread (a native
   * `/new` or `/fork`), and a thread never announced to this client do not.
   */
  async readSubagentInput(threadId: string, includeTurns = false): Promise<{ direct: boolean; activeTurnId?: string }> {
    if (this.threadScope(threadId) !== 'descendant') return { direct: false };
    const child = asRecord(asRecord(await this.request('thread/read', { threadId, includeTurns })).thread);
    if (child.id !== threadId) return { direct: false };
    const status = asRecord(child.status).type;
    const turns = Array.isArray(child.turns) ? child.turns.map(asRecord) : [];
    const activeTurn = turns.findLast(turn => turn.status === 'inProgress');
    if (status === 'active' && !includeTurns) return { direct: true };
    if (status === 'active' && typeof activeTurn?.id === 'string') {
      return { direct: true, activeTurnId: activeTurn.id };
    }
    return { direct: status === 'idle' };
  }

  async sendSubagentMessage(threadId: string, text: string): Promise<unknown> {
    const inputState = await this.readSubagentInput(threadId, true);
    if (!inputState.direct) throw new Error('Direct input is unavailable for this subagent.');
    const input = [{ type: 'text', text, text_elements: [] }];
    // A raced turn completion is rejected by Codex; never retry as a new turn.
    return inputState.activeTurnId
      ? this.request('turn/steer', { threadId, input, expectedTurnId: inputState.activeTurnId })
      : this.request('turn/start', { threadId, input });
  }

  readAccount(): Promise<unknown> {
    return this.request('account/read', {});
  }

  answerApproval(id: number | string, decision: string): void {
    this.write({ id, result: { decision } });
  }

  answerUserInput(id: number | string, answers: Record<string, string[]>): void {
    // ToolRequestUserInputResponse: each answer is { answers: string[] }.
    const wrapped = Object.fromEntries(Object.entries(answers).map(([questionId, values]) => [questionId, { answers: values }]));
    this.write({ id, result: { answers: wrapped } });
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS): Promise<T> {
    const id = this.nextRequestId++;
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`Timed out waiting for ${method}.`));
      }, timeoutMs);
      this.pending.set(String(id), { method, timeout, resolve: value => resolve(value as T), reject });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(String(id));
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  stop(): void {
    const transport = this.transport;
    this.transport = undefined;
    transport?.close();
    this.child?.kill('SIGTERM');
    this.child = undefined;
    this.sessionState = { ...this.sessionState, state: 'closed', activeTurnId: undefined };
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('codex app-server stopped.'));
    }
    this.pending.clear();
    void this.capture?.close();
  }

  private spawnChild(args: string[]): ChildProcessWithoutNullStreams {
    const binary = this.options.codexBinary ?? 'codex';
    const options: SpawnOptionsWithoutStdio = {
      cwd: this.options.cwd,
      // PAN-5754: the agent's own git runs the repository's hooks; only the dashboard's git skips them.
      env: withoutGitRepoExecGuard({ ...process.env, ...(this.options.codexHome ? { CODEX_HOME: this.options.codexHome } : {}) }),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: this.options.hideWindow ?? false,
    };
    const child = this.options.spawnProcess?.(args, options) ?? spawn(binary, args, options);
    this.child = child;
    child.stderr.on('data', chunk => this.handleStderr(String(chunk)));
    child.once('exit', (code, signal) => this.handleExit(child, code, signal));
    return child;
  }

  /**
   * Spawn `app-server --listen unix://<path>` and connect to it. On a failed
   * connection the child is stopped and awaited before returning false, so the
   * stdio fallback never runs a second app-server beside the first.
   */
  private async startNative(socketPath: string): Promise<boolean> {
    // An app-server left by a host that was SIGKILLed keeps serving (it does
    // not exit when its stdin closes in --listen mode) and would delete the new
    // socket when it finally exits. Stop it before reusing the path.
    await this.reapOrphanedNativeServer(socketPath);
    // A socket file left by a crashed earlier run would make the listen fail.
    await rm(socketPath, { force: true });
    const child = this.spawnChild(['app-server', '--listen', nativeEndpointUrl(socketPath)]);
    if (typeof child.pid === 'number') {
      await this.processOps.writeText(nativePidPath(socketPath), `${child.pid}\n`).catch(() => undefined);
    }
    this.nativeFallbackChild = child;
    // The native transport does not use the child's stdio; keep the pipe drained.
    child.stdout.resume();
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    try {
      const connect = this.options.connectNative ?? ((path: string) => connectUnixWebSocketTransport(path));
      this.useTransport(await connect(socketPath), { stopOnClose: true });
      this.nativeFallbackChild = undefined;
      return true;
    } catch (error) {
      this.emit('warning', `native app-server endpoint unavailable, using stdio: ${error instanceof Error ? error.message : String(error)}`);
      child.kill('SIGTERM');
      await exited;
      if (this.child === child) this.child = undefined;
      return false;
    }
  }

  /**
   * Stop the app-server a previous host recorded in `app.pid`, but only when
   * that pid is still a codex app-server listening on this exact socket (a
   * reused pid belongs to someone else and is left alone).
   */
  private async reapOrphanedNativeServer(socketPath: string): Promise<void> {
    const ops = this.processOps;
    const raw = await ops.readText(nativePidPath(socketPath)).catch(() => undefined);
    const pid = Number(raw?.trim());
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || !ops.isAlive(pid)) return;
    const cmdline = await ops.readCmdline(pid).catch(() => undefined);
    if (!cmdline || !cmdline.includes('app-server') || !cmdline.includes(nativeEndpointUrl(socketPath))) return;
    this.emit('warning', `stopping orphaned codex app-server ${pid} still listening on ${nativeEndpointUrl(socketPath)}`);
    ops.kill(pid, 'SIGTERM');
    for (let waited = 0; waited < ORPHAN_TERM_GRACE_MS && ops.isAlive(pid); waited += ORPHAN_POLL_MS) {
      await ops.sleep(ORPHAN_POLL_MS);
    }
    if (ops.isAlive(pid)) {
      ops.kill(pid, 'SIGKILL');
      await ops.sleep(ORPHAN_POLL_MS);
    }
  }

  /**
   * Synchronous last resort for the host's `process.on('exit')`: kill the
   * app-server child so it never outlives its host.
   */
  killChildSync(): void {
    try {
      this.child?.kill('SIGTERM');
    } catch {
      // Already gone.
    }
  }

  private useTransport(rawTransport: AppServerTransport, options: { stopOnClose: boolean }): void {
    const transport = this.capture ? captureAppServerTransport(rawTransport, this.capture) : rawTransport;
    this.transport = transport;
    transport.onMessage(line => this.handleLine(line));
    // stdio ends with the child, whose exit event reports it. A native socket
    // can close with the child still alive; it is the manager's only channel,
    // so stop the runtime rather than leave an unreachable app-server.
    if (!options.stopOnClose) return;
    transport.onClose((reason) => {
      if (this.transport !== transport) return;
      this.emit('warning', `codex app-server connection closed: ${reason}`);
      this.stop();
      this.emitExit({ code: null, signal: null });
    });
  }

  private emitExit(exit: { code: number | null; signal: NodeJS.Signals | null }): void {
    if (this.exitEmitted) return;
    this.exitEmitted = true;
    // The endpoint died with the app-server; never report it as attachable.
    if (this.transportInfo.kind === 'unix') {
      this.transportInfo = { kind: 'stdio', unavailableReason: 'exited', cliVersion: this.transportInfo.cliVersion };
    }
    this.emit('exit', exit);
  }

  private async assertSupportedVersion(): Promise<string> {
    const raw = await (this.options.readVersion?.() ?? execFileAsync(this.options.codexBinary ?? 'codex', ['--version'], {
      cwd: this.options.cwd,
      ...versionCall(VERSION_TIMEOUT_MS),
    }).then(result => result.stdout));
    const installed = parseCodexCliVersion(raw);
    if (!installed) throw new Error(`Could not parse Codex CLI version from: ${raw.trim()}`);
    if (compareVersions(installed, MINIMUM_CODEX_VERSION) < 0) {
      throw new Error(`Codex CLI ${installed} is unsupported; upgrade to ${MINIMUM_CODEX_VERSION} or newer.`);
    }
    return installed;
  }

  private handleLine(line: string): void {
    let message: AppServerMessage;
    try {
      message = JSON.parse(line) as AppServerMessage;
    } catch {
      this.emit('warning', `Ignoring invalid codex app-server JSON: ${line}`);
      return;
    }
    const scope = message.method ? this.routeScope(message) : 'none';
    if (scope === 'foreign') {
      // PAN-3835: a thread outside this conversation's tree (a native TUI
      // `/new` or `/fork`, a Codex title thread). It never touches the owner's
      // state, pending requests, activity, or cost.
      this.emit('foreign-thread', message);
      return;
    }
    if (message.method && message.id !== undefined) {
      // Owner, sub-agent, and unclassified threads: a server request is always
      // surfaced. Dropping one would hang the turn that waits on it.
      this.emit('request', message);
    } else if (message.method) {
      // Only the owner thread (or a thread-less event) moves the owner state;
      // a sub-agent's turn/started must not look like the owner's turn.
      if (scope === 'owner' || scope === 'none') this.applyNotification(message);
      this.emit('notification', message);
    } else if (message.id !== undefined) {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      clearTimeout(pending.timeout);
      this.pending.delete(String(message.id));
      if (message.error?.message) pending.reject(new Error(`${pending.method} failed: ${String(message.error.message)}`));
      else pending.resolve(message.result);
    }
  }

  // thread/start and thread/resume responses both carry the thread; the
  // thread/started notification fires only for fresh threads, so on resume the
  // response is the only source of the active threadId.
  private applyThreadResult(result: unknown): void {
    const thread = asRecord(asRecord(result).thread);
    if (typeof thread.id === 'string') {
      this.sessionState = { ...this.sessionState, state: 'idle', threadId: thread.id };
    }
  }

  /**
   * Which part of this app-server a thread belongs to (PAN-3835):
   * - `owner`: the pinned thread, taken only from this manager's own
   *   start/resume, so a second client can never rebind it;
   * - `descendant`: a thread whose `thread/started` named the owner or another
   *   descendant as `parentThreadId` (Codex sub-agents);
   * - `foreign`: announced by `thread/started` outside that tree (a native
   *   `/new` or `/fork`, a Codex title thread);
   * - `unknown`: never announced to this client.
   */
  threadScope(threadId: string): ThreadScope {
    if (threadId === this.sessionState.threadId) return 'owner';
    if (this.descendantThreads.has(threadId)) return 'descendant';
    if (this.foreignThreads.has(threadId)) return 'foreign';
    return 'unknown';
  }

  /**
   * codex-cli 0.153.4 does not send `thread/started` for a sub-agent thread.
   * The spawn is visible only as a `collabAgentToolCall` item on the spawning
   * thread (`receiverThreadIds`), verified live. Receivers of a call made from
   * inside the owner tree join the tree. The item is positive evidence, so it
   * overrides a `foreign` classification (PAN-4031): a sub-agent whose
   * `thread/started` arrived before its parent joined the tree would otherwise
   * stay foreign, and its approvals would only be logged while the turn hangs.
   */
  private adoptSpawnedAgents(message: AppServerMessage, threadId: string): void {
    if (message.method !== 'item/started' && message.method !== 'item/completed') return;
    const item = asRecord(asRecord(message.params).item);
    // Only a spawn creates a thread. `wait`, `sendInput`, `resumeAgent` and
    // `closeAgent` name existing receivers and must not pull a foreign thread
    // (a native `/new`) into the tree (PAN-4031 review).
    if (item.type !== 'collabAgentToolCall' || item.tool !== 'spawnAgent' || !Array.isArray(item.receiverThreadIds)) return;
    const scope = this.threadScope(threadId);
    if (scope !== 'owner' && scope !== 'descendant') return;
    for (const receiver of item.receiverThreadIds) {
      if (typeof receiver !== 'string') continue;
      const receiverScope = this.threadScope(receiver);
      if (receiverScope !== 'unknown' && receiverScope !== 'foreign') continue;
      this.foreignThreads.delete(receiver);
      this.descendantThreads.add(receiver);
    }
  }

  /** Classify a message, recording the tree membership a `thread/started` announces. */
  private routeScope(message: AppServerMessage): ThreadScope | 'none' {
    const threadId = messageThreadId(message);
    if (!threadId) return 'none';
    this.adoptSpawnedAgents(message, threadId);
    if (message.method === 'thread/started' && this.threadScope(threadId) === 'unknown') {
      const thread = asRecord(asRecord(message.params).thread);
      const parent = typeof thread.parentThreadId === 'string' ? thread.parentThreadId : undefined;
      const parentScope = parent ? this.threadScope(parent) : undefined;
      if (parentScope === 'owner' || parentScope === 'descendant') {
        this.descendantThreads.add(threadId);
      } else if (!this.sessionState.threadId && this.startingOwnThread && !parent && thread.ephemeral !== true) {
        // The announcement of this manager's own in-flight thread/start.
        return 'owner';
      } else {
        this.foreignThreads.add(threadId);
      }
    }
    return this.threadScope(threadId);
  }

  private applyNotification(message: AppServerMessage): void {
    const params = asRecord(message.params);
    if (message.method === 'thread/started') {
      const threadId = messageThreadId(message);
      if (threadId && !this.sessionState.threadId && this.startingOwnThread) {
        this.sessionState = { ...this.sessionState, state: 'idle', threadId };
      }
      return;
    }
    if (message.method === 'turn/started') {
      const turn = asRecord(params.turn);
      const activeTurnId = typeof turn.id === 'string' ? turn.id : typeof params.turnId === 'string' ? params.turnId : undefined;
      this.sessionState = { ...this.sessionState, state: 'running', lastTurnStatus: undefined, ...(activeTurnId ? { activeTurnId } : {}) };
      return;
    }
    if (message.method === 'turn/completed') {
      const status = asRecord(params.turn).status;
      const lastTurnStatus = status === 'completed' || status === 'interrupted' || status === 'failed' ? status : undefined;
      this.sessionState = { ...this.sessionState, state: 'idle', activeTurnId: undefined, lastTurnStatus };
      return;
    }
    if (message.method === 'error' && params.willRetry !== true) {
      this.sessionState = { ...this.sessionState, state: 'error', activeTurnId: undefined };
    }
  }

  private buildThreadParams(options: ThreadOptions): Record<string, unknown> {
    return {
      model: options.model,
      cwd: options.cwd ?? this.options.cwd,
      ...(options.developerInstructions ? { developerInstructions: options.developerInstructions } : {}),
      ...(options.permissions ? {
        approvalPolicy: options.permissions.approvalPolicy,
        sandbox: options.permissions.sandbox,
        approvalsReviewer: options.permissions.approvalsReviewer,
      } : {}),
      experimentalRawEvents: false,
    };
  }

  private handleStderr(value: string): void {
    const clean = stripAnsi(value).trim();
    if (!clean || /state db missing rollout path for thread|find_thread_path_by_id_str_in_subdir/i.test(clean)) return;
    if (/\bERROR\b/i.test(clean)) this.emit('stderr', clean);
  }

  private handleExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): void {
    if (child === this.nativeFallbackChild) {
      this.nativeFallbackChild = undefined;
      return;
    }
    if (this.child === child) this.child = undefined;
    this.emitExit({ code, signal });
  }

  private write(message: AppServerMessage): void {
    if (!this.transport) throw new Error('Cannot write to codex app-server: not connected.');
    this.transport.send(message);
  }
}

/** The thread a notification or server request is scoped to, if any. */
export function messageThreadId(message: AppServerMessage): string | undefined {
  const params = asRecord(message.params);
  if (typeof params.threadId === 'string') return params.threadId;
  const thread = asRecord(params.thread);
  return typeof thread.id === 'string' ? thread.id : undefined;
}

export function parseCodexCliVersion(raw: string): string | undefined {
  return raw.match(/\d+\.\d+\.\d+/)?.[0];
}

/** Installed Codex CLI version, or undefined when it cannot be run or parsed. Never throws, never caches. */
export async function readCodexCliVersion(binary = 'codex'): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(binary, ['--version'], versionCall(VERSION_TIMEOUT_MS));
    return parseCodexCliVersion(stdout);
  } catch {
    return undefined;
  }
}

function stripAnsi(value: string): string {
  return value
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '')
    .replace(/\x1B[@-_]/g, '');
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function isActiveWriterResumeError(message: string): boolean {
  return /thread\/resume/i.test(message) && /active writer|thread-store conflict/i.test(message);
}

function isMissingThreadResumeError(message: string): boolean {
  return /thread\/resume/i.test(message) && /not found|missing thread|no such thread|unknown thread|does not exist/i.test(message);
}
