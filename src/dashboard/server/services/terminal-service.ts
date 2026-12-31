/**
 * TerminalService — dual-runtime PTY terminal streaming (PAN-428 B20)
 *
 * Implements the terminal RPC surface: open, write, resize, close, and
 * streamSession. Uses Bun.spawn under Bun and node-pty under Node.
 *
 * Key behaviours (from CLAUDE.md + existing /ws/terminal handler):
 *  - Deferred PTY spawn: PTY is not started until the first resize call.
 *  - Stale data suppression: suppress ~200ms of initial PTY burst, then
 *    toggle dimensions to force SIGWINCH + full repaint.
 *  - On stream/close: do NOT kill the PTY — just remove from tracking.
 */

import { Cause, Effect, Layer, Queue, Context, Stream } from 'effect';
import { homedir } from 'node:os';
import { isTerminalHandle, PanRpcError, terminalHandle, TerminalOutput, type BackendPane } from '@overdeck/contracts';
import { buildTmuxArgs, resizeWindow, sessionExists } from '../../../lib/tmux.js';
import { buildChildEnvWithoutTmux } from '../../../lib/child-env.js';
import { findHerdrAgent, probeHerdrAgentLiveness, type HerdrLivenessProbe } from '../../../lib/terminal-backends/herdr.js';
import { controlTerminal, observeTerminal } from '../../../lib/terminal-backends/herdr-stream.js';
import { findDashboardTerminalId } from '../../../lib/terminal-backends/dashboard-terminal.js';
import { resolveLaunchBackend } from '../../../lib/terminal-backends/launch.js';
import { findHerdrCompanionTerminalId } from '../../../lib/overdeck/companion-terminal/herdr-host.js';
import { hostTerminalBackendName } from '../../../lib/terminal-backends/select.js';
import type { TerminalBackendName, TerminalControl, TerminalObservation } from '../../../lib/terminal-backends/types.js';

// ─── Runtime detection ────────────────────────────────────────────────────────

declare const Bun: unknown;
function isBun(): boolean {
  return typeof Bun !== 'undefined';
}

// ─── PTY process abstraction ──────────────────────────────────────────────────

interface PtyProcess {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(cb: (data: string) => void): () => void;
  onExit(cb: (exitCode: number) => void): () => void;
}

// ─── Bun PTY wrapper ──────────────────────────────────────────────────────────

class BunPtyProcess implements PtyProcess {
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(exitCode: number) => void>();
  private readonly decoder = new TextDecoder();
  private didExit = false;

  constructor(private readonly proc: { pid: number; exited: Promise<number>; signalCode?: number | null; terminal?: { write(d: string): void; resize?(c: number, r: number): void } }) {
    void proc.exited
      .then((code) => this.emitExit(Number.isInteger(code) ? code : 0))
      .catch(() => this.emitExit(1));
  }

  write(data: string): void {
    const t = (this.proc as { terminal?: { write(d: string): void } }).terminal;
    if (!t) throw new Error('Bun PTY terminal handle unavailable');
    t.write(data);
  }

  resize(cols: number, rows: number): void {
    const t = (this.proc as { terminal?: { resize?(c: number, r: number): void } }).terminal;
    if (!t?.resize) throw new Error('Bun PTY resize unavailable');
    t.resize(cols, rows);
  }

  onData(cb: (data: string) => void): () => void {
    this.dataListeners.add(cb);
    return () => { this.dataListeners.delete(cb); };
  }

  onExit(cb: (exitCode: number) => void): () => void {
    this.exitListeners.add(cb);
    return () => { this.exitListeners.delete(cb); };
  }

  emitData(data: Uint8Array): void {
    if (this.didExit) return;
    const text = this.decoder.decode(data, { stream: true });
    if (text.length === 0) return;
    for (const l of this.dataListeners) l(text);
  }

  private emitExit(code: number): void {
    if (this.didExit) return;
    this.didExit = true;
    const remainder = this.decoder.decode();
    if (remainder.length > 0) {
      for (const l of this.dataListeners) l(remainder);
    }
    for (const l of this.exitListeners) l(code);
  }
}

// ─── Node PTY wrapper ─────────────────────────────────────────────────────────

class NodePtyProcess implements PtyProcess {
  constructor(private readonly proc: import('@lydell/node-pty').IPty) {}

  write(data: string): void { this.proc.write(data); }
  resize(cols: number, rows: number): void { this.proc.resize(cols, rows); }

  onData(cb: (data: string) => void): () => void {
    const d = this.proc.onData(cb);
    return () => { d.dispose(); };
  }

  onExit(cb: (exitCode: number) => void): () => void {
    const d = this.proc.onExit(({ exitCode }) => cb(exitCode));
    return () => { d.dispose(); };
  }
}

// ─── PTY spawn ────────────────────────────────────────────────────────────────

async function waitForTmuxSession(sessionName: string, timeoutMs = 60000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await Effect.runPromise(sessionExists(sessionName))) {
      return;
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for tmux session ${sessionName} (${timeoutMs}ms)`);
}

// Cache the node-pty module so spawn + onData registration have no async gap
let _nodePtyModule: typeof import('@lydell/node-pty') | null = null;
async function getNodePty() {
  if (!_nodePtyModule) _nodePtyModule = await import('@lydell/node-pty');
  return _nodePtyModule;
}

/** Spawn PTY immediately — caller must ensure tmux session exists. */
function spawnPtyImmediate(sessionName: string, cols: number, rows: number): PtyProcess {
  const env = buildChildEnvWithoutTmux(process.env, {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
  });
  const cwd = homedir();

  if (isBun()) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const BunGlobal = globalThis as any;
    let processHandle: BunPtyProcess | null = null;
    const subprocess = BunGlobal.Bun.spawn(['tmux', ...buildTmuxArgs(['attach-session', '-t', sessionName])], {
      cwd,
      env,
      terminal: {
        cols,
        rows,
        data: (_terminal: unknown, data: Uint8Array) => {
          processHandle?.emitData(data);
        },
      },
    });
    processHandle = new BunPtyProcess(subprocess);
    return processHandle;
  } else {
    if (!_nodePtyModule) throw new Error('node-pty not loaded — call getNodePty() first');
    const proc = _nodePtyModule.spawn('tmux', buildTmuxArgs(['attach-session', '-t', sessionName]), {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env,
    });
    return new NodePtyProcess(proc);
  }
}

// ─── Internal session state ───────────────────────────────────────────────────

interface TerminalSessionState {
  sessionName: string;
  ptyProcess: PtyProcess | null;
  ptyStarted: boolean;
  lastCols: number;
  lastRows: number;
  pendingInput: string[];
  /** Queue used by the Effect stream to receive terminal output chunks. */
  queue: Queue.Queue<TerminalOutput, PanRpcError | Cause.Done> | null;
}

// ─── Herdr terminal bridge (PAN-3917 FR-4) ───────────────────────────────────

export interface ResolveHerdrTerminalIdDeps {
  readonly backendName: () => Promise<string>;
  readonly findAgent: (sessionName: string) => Promise<{ readonly terminalId: string } | null>;
  readonly findCompanion: (sessionName: string) => Promise<string | null>;
  readonly findDashboardTerminal: (sessionName: string) => Promise<string | null>;
}

const defaultResolveDeps: ResolveHerdrTerminalIdDeps = {
  backendName: async () => (await resolveLaunchBackend()).name,
  findAgent: (sessionName) => findHerdrAgent(sessionName),
  findCompanion: (sessionName) => findHerdrCompanionTerminalId(sessionName),
  findDashboardTerminal: (sessionName) => findDashboardTerminalId(sessionName),
};

/** The names of the terminals that hold no agent: a sign-in, a plain shell, a Run command. */
const DASHBOARD_TERMINAL_NAME = /^(?:reauth|term|ws-run)-/;

/**
 * The Herdr terminal id behind an Overdeck session name, or null when this host
 * runs on tmux or the name is neither a live Herdr agent nor a companion. An
 * agent's live Herdr name is the Overdeck agent id (the adapter binds it with
 * `agent.rename`), so one `agent.get` answers it. A companion is not an agent
 * (no `agentId` token — PAN-5122 D2), so it is found by its own `companion`
 * token instead. So is a terminal without an agent, which only Windows has in
 * Herdr (PAN-8132).
 */
export async function resolveHerdrTerminalId(
  sessionName: string,
  deps: ResolveHerdrTerminalIdDeps = defaultResolveDeps,
): Promise<string | null> {
  try {
    if ((await deps.backendName()) !== 'herdr') return null;
    if (DASHBOARD_TERMINAL_NAME.test(sessionName)) return await deps.findDashboardTerminal(sessionName);
    const agent = await deps.findAgent(sessionName);
    if (agent) return agent.terminalId;
    return sessionName.startsWith('companion-') ? await deps.findCompanion(sessionName) : null;
  } catch {
    return null;
  }
}

/** Where a terminal WebSocket attaches: a Herdr terminal, a tmux session, or nothing. */
export type TerminalAttachTarget =
  | { readonly kind: 'herdr'; readonly terminalId: string }
  | { readonly kind: 'tmux' }
  | { readonly kind: 'missing' }
  /** Herdr did not answer, so whether the session exists is unknown (PAN-7053). */
  | { readonly kind: 'backend-down' }
  /** The name is a Herdr terminal handle that no live pane carries (PAN-7454). */
  | { readonly kind: 'stale-handle' };

export interface TerminalAttachTargetDeps {
  readonly resolveHerdr: (sessionName: string) => Promise<string | null>;
  readonly listTmuxSessions: () => Promise<readonly string[]>;
  readonly tmuxSessionExists: (sessionName: string) => Promise<boolean>;
  readonly isRespawnPending: (sessionName: string) => boolean;
  readonly waitForRespawn: (sessionName: string, timeoutMs: number) => Promise<boolean>;
  /** True when the configured backend cannot say whether the session exists. */
  readonly backendDown: (sessionName: string) => Promise<boolean>;
  /** The agent whose live pane carries this Herdr handle, or null. */
  readonly agentForHandle: (handle: string) => Promise<string | null>;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Herdr is the backend and gave no answer about this session; "no such agent" is an answer. */
export async function herdrGaveNoAnswer(
  sessionName: string,
  deps: {
    readonly backendName: () => Promise<TerminalBackendName>;
    readonly probe: (sessionName: string) => Promise<HerdrLivenessProbe>;
  } = { backendName: hostTerminalBackendName, probe: (name) => probeHerdrAgentLiveness(name) },
): Promise<boolean> {
  return (await deps.backendName()) === 'herdr' && (await deps.probe(sessionName)).kind === 'indeterminate';
}

/** The agent of the live pane that carries this handle (PAN-7454). */
export function agentForTerminalHandle(handle: string, panes: readonly BackendPane[]): string | null {
  const wanted = terminalHandle(handle);
  return panes.find((pane) => pane.state !== 'exited' && pane.terminalId === wanted && pane.agentId)?.agentId ?? null;
}

/**
 * A saved tab or bookmark can still name a Herdr handle (PAN-7454). It attaches
 * through the agent that owns the handle now. An inventory that Herdr could not
 * fill lists no pane or old ones, so "gone" is said only while Herdr answers.
 */
async function resolveHandleTarget(handle: string, deps: TerminalAttachTargetDeps): Promise<TerminalAttachTarget> {
  let agentId: string | null;
  try {
    agentId = await deps.agentForHandle(handle);
  } catch {
    return { kind: 'backend-down' };
  }
  const terminalId = agentId ? await deps.resolveHerdr(agentId) : null;
  if (terminalId) return { kind: 'herdr', terminalId };
  return { kind: (await deps.backendDown(agentId ?? handle)) ? 'backend-down' : 'stale-handle' };
}

/**
 * Resolve a terminal attach, riding out a respawn (PAN-3921, review of #4104
 * F5). A conversation mid switch-model / resume has no pane for a while; the
 * Herdr terminal id is resolved again AFTER the respawn lands — a Herdr
 * conversation comes back on a new terminal — and tmux is chosen only when
 * Herdr truly holds nothing and the tmux session exists. A Herdr pane can
 * take a moment to become resolvable after its launch, so the post-respawn
 * lookup is retried briefly. Throws when tmux cannot be listed. A session that
 * is nowhere while Herdr does not answer is `backend-down`, not `missing`: the
 * client must not report a live conversation as ended (PAN-7053).
 */
export async function resolveTerminalAttachTarget(
  sessionName: string,
  respawnWaitMs: number,
  deps: TerminalAttachTargetDeps,
): Promise<TerminalAttachTarget> {
  if (isTerminalHandle(sessionName)) return resolveHandleTarget(sessionName, deps);
  const initial = await deps.resolveHerdr(sessionName);
  if (initial) return { kind: 'herdr', terminalId: initial };
  if ((await deps.listTmuxSessions()).includes(sessionName)) return { kind: 'tmux' };
  if (!deps.isRespawnPending(sessionName)) return { kind: (await deps.backendDown(sessionName)) ? 'backend-down' : 'missing' };
  if (!(await deps.waitForRespawn(sessionName, respawnWaitMs))) return { kind: 'missing' };
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < 3; attempt++) {
    const terminalId = await deps.resolveHerdr(sessionName);
    if (terminalId) return { kind: 'herdr', terminalId };
    if (await deps.tmuxSessionExists(sessionName)) return { kind: 'tmux' };
    await sleep(1_000);
  }
  return { kind: 'missing' };
}

/** The two Herdr stream openers; the real ones in production, fakes in tests. */
export interface HerdrTerminalStreams {
  readonly control: (terminalId: string, deps: { cols: number; rows: number }) => TerminalControl;
  readonly observe: (terminalId: string, deps: { cols: number; rows: number }) => TerminalObservation;
}

const defaultHerdrStreams: HerdrTerminalStreams = { control: controlTerminal, observe: observeTerminal };

/**
 * A Herdr terminal wearing the PTY interface. Only a `control` attach resizes
 * the PTY, and only control frames follow a later resize — an `observe`
 * stream stays at the size it opened with — so the bridge takes control at
 * attach and streams the control output. A refused controller (another client
 * already holds it) falls back to a read-only `observe` stream at the same
 * dims.
 */
export class HerdrTerminalProcess implements PtyProcess {
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(exitCode: number) => void>();
  private controller: TerminalControl | null = null;
  private observation: TerminalObservation | null = null;
  private cols: number;
  private rows: number;
  /** Set by `close()` before anything else, so a concurrent pump never opens a fallback observe stream. */
  private ended = false;
  private exitEmitted = false;
  private deliveredFirstFrame = false;
  private loggedReadOnlyFallback = false;

  constructor(
    private readonly terminalId: string,
    cols: number,
    rows: number,
    private readonly streams: HerdrTerminalStreams = defaultHerdrStreams,
  ) {
    this.cols = cols;
    this.rows = rows;
    const controller = streams.control(terminalId, { cols, rows });
    this.controller = controller;
    void this.pumpControl(controller);
  }

  private async pumpControl(controller: TerminalControl): Promise<void> {
    for await (const frame of controller.frames) {
      if (frame.kind === 'snapshot' || frame.kind === 'output') {
        this.deliveredFirstFrame = true;
        for (const listener of this.dataListeners) listener(frame.data);
      } else if (frame.kind === 'exit') {
        if (!this.deliveredFirstFrame && !this.ended) this.fallBackToReadOnly();
        else this.emitExit(frame.code ?? 0);
        return;
      }
    }
    if (!this.deliveredFirstFrame && !this.ended) this.fallBackToReadOnly();
    else this.emitExit(0);
  }

  /** The control attach was refused: serve the terminal read-only instead. */
  private fallBackToReadOnly(): void {
    this.controller = null;
    const observation = this.streams.observe(this.terminalId, { cols: this.cols, rows: this.rows });
    this.observation = observation;
    if (!this.loggedReadOnlyFallback) {
      this.loggedReadOnlyFallback = true;
      console.warn(
        `[terminal-service] Herdr terminal ${this.terminalId} is controlled by another client; serving it read-only`,
      );
    }
    void this.pumpObserve(observation);
  }

  private async pumpObserve(observation: TerminalObservation): Promise<void> {
    for await (const frame of observation.frames) {
      if (frame.kind === 'snapshot' || frame.kind === 'output') {
        for (const listener of this.dataListeners) listener(frame.data);
      } else if (frame.kind === 'exit') {
        this.emitExit(frame.code ?? 0);
        return;
      }
    }
    this.emitExit(0);
  }

  private emitExit(code: number): void {
    if (this.exitEmitted) return;
    this.exitEmitted = true;
    for (const listener of this.exitListeners) listener(code);
  }

  write(data: string): void {
    this.controller?.write(data);
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.controller?.resize(cols, rows);
  }

  onData(cb: (data: string) => void): () => void {
    this.dataListeners.add(cb);
    return () => { this.dataListeners.delete(cb); };
  }

  onExit(cb: (exitCode: number) => void): () => void {
    this.exitListeners.add(cb);
    return () => { this.exitListeners.delete(cb); };
  }

  close(): void {
    this.ended = true;
    this.controller?.close();
    this.observation?.close();
    this.emitExit(0);
  }
}

// ─── Service interface ────────────────────────────────────────────────────────

export interface TerminalServiceShape {
  open(sessionName: string, cols: number, rows: number): Effect.Effect<{ sessionName: string }, PanRpcError>;
  write(sessionName: string, data: string): Effect.Effect<void, PanRpcError>;
  resize(sessionName: string, cols: number, rows: number): Effect.Effect<void, PanRpcError>;
  close(sessionName: string): Effect.Effect<void, PanRpcError>;
  streamSession(sessionName: string, cols: number, rows: number): Stream.Stream<TerminalOutput, PanRpcError>;
}

export class TerminalService extends Context.Service<TerminalService, TerminalServiceShape>()(
  'overdeck/dashboard/TerminalService',
) {}

// ─── Service implementation ───────────────────────────────────────────────────

export const TerminalServiceLive = Layer.effect(
  TerminalService,
  Effect.sync(() => {
    const sessions = new Map<string, TerminalSessionState>();

    /** Start the PTY for a session and wire up data/exit callbacks. */
    function startPty(state: TerminalSessionState, cols: number, rows: number): void {
      if (state.ptyStarted) return;
      state.ptyStarted = true;
      state.lastCols = cols;
      state.lastRows = rows;

      console.log(`[terminal-service] Spawning PTY for ${state.sessionName} at ${cols}x${rows}`);

      // Wait for tmux session + preload node-pty, then spawn PTY and register
      // callbacks with ZERO async gap. This ensures onData is registered before
      // any data can be emitted from the initial tmux screen paint.
      //
      // PAN-3917: on a Herdr host the terminal is not a tmux session at all —
      // it is a Herdr terminal id, streamed through `observe`/`control`. That
      // bridge wears the same PtyProcess interface, so everything below is
      // unchanged; only the tmux wait and the SIGWINCH toggle are skipped.
      resolveHerdrTerminalId(state.sessionName).then(async (herdrTerminalId) => {
        if (herdrTerminalId) {
          const bridge = new HerdrTerminalProcess(herdrTerminalId, cols, rows);
          state.ptyProcess = bridge;
          bridge.onData((data) => {
            if (state.queue && state.queue.state._tag !== "Done") {
              Queue.offerUnsafe(Queue.asEnqueue(state.queue), { sessionName: state.sessionName, data });
            }
          });
          bridge.onExit((exitCode) => {
            state.ptyProcess = null;
            if (state.queue && state.queue.state._tag !== "Done") Queue.endUnsafe(Queue.asEnqueue(state.queue));
            console.log(`[terminal-service] Herdr terminal ${herdrTerminalId} ended with code ${exitCode}`);
            sessions.delete(state.sessionName);
          });
          for (const input of state.pendingInput) bridge.write(input);
          state.pendingInput.length = 0;
          return;
        }
        await Promise.all([waitForTmuxSession(state.sessionName), getNodePty()]);
        // spawnPtyImmediate is now SYNCHRONOUS (node-pty cached) — no microtask gap
        const proc = spawnPtyImmediate(state.sessionName, cols, rows);
        state.ptyProcess = proc;

        // Register data handler SYNCHRONOUSLY with spawn — no async gap.
        let chunkCount = 0;
        proc.onData((data) => {
          chunkCount++;
          if (chunkCount <= 5) {
            console.log(`[terminal-service] ${state.sessionName} chunk#${chunkCount} len=${data.length} queueOk=${!!(state.queue && state.queue.state._tag !== "Done")}`);
          }
          if (state.queue && state.queue.state._tag !== "Done") {
            Queue.offerUnsafe(Queue.asEnqueue(state.queue), { sessionName: state.sessionName, data });
          }
        });

        // Dimension toggle after 200ms: force tmux to repaint at the correct size.
        setTimeout(() => {
          if (!state.ptyProcess) return;
          try { proc.resize(cols - 1, rows); } catch { return; }
          Effect.runPromise(resizeWindow(state.sessionName, cols - 1, rows))
            .then(() => new Promise<void>((r) => setTimeout(r, 50)))
            .then(() => {
              if (!state.ptyProcess) return;
              try { proc.resize(cols, rows); } catch { return; }
              return Effect.runPromise(resizeWindow(state.sessionName, cols, rows));
            })
            .catch(() => {});
        }, 200);

        proc.onExit((exitCode) => {
          console.log(`[terminal-service] PTY for ${state.sessionName} exited with code ${exitCode}`);
          state.ptyProcess = null; // Mark dead so resize guards work
          if (state.queue && state.queue.state._tag !== "Done") {
            if (exitCode !== 0) {
              // Non-zero exit (e.g., tmux session doesn't exist yet) — fail with error
              // so WsTransport.subscribe() retries instead of treating it as clean end.
              Queue.failCauseUnsafe(Queue.asEnqueue(state.queue),
                Cause.fail(new PanRpcError({ message: `PTY exited with code ${exitCode}`, code: 'TERMINAL_PTY_EXIT' })),
              );
            } else {
              Queue.endUnsafe(Queue.asEnqueue(state.queue));
            }
          }
          sessions.delete(state.sessionName);
        });

        // Flush pending input that arrived before PTY was ready.
        for (const input of state.pendingInput) {
          proc.write(input);
        }
        state.pendingInput.length = 0;
      }).catch((err) => {
        console.error(`[terminal-service] Failed to spawn PTY for ${state.sessionName}:`, err);
        if (state.queue && state.queue.state._tag !== "Done") {
          Queue.endUnsafe(Queue.asEnqueue(state.queue));
        }
        sessions.delete(state.sessionName);
      });
    }

    const open: TerminalServiceShape['open'] = (sessionName, cols, rows) =>
      Effect.gen(function* () {
        // Idempotent: reuse if already open.
        if (!sessions.has(sessionName)) {
          sessions.set(sessionName, {
            sessionName,
            ptyProcess: null,
            ptyStarted: false,
            lastCols: cols,
            lastRows: rows,
            pendingInput: [],
            queue: null,
          });
        }
        const state = sessions.get(sessionName)!;
        // Deferred spawn: startPty is called when the first resize arrives (or here if
        // cols/rows are already known from the open call). Per CLAUDE.md, both local
        // and remote handlers wait for the first resize message from the client. Since
        // the RPC protocol passes cols/rows in the open call we start immediately.
        if (!state.ptyStarted) {
          startPty(state, cols, rows);
        }
        return { sessionName };
      }).pipe(
        Effect.mapError((e) =>
          new PanRpcError({ message: `terminalOpen failed: ${String(e)}`, code: 'TERMINAL_ERROR' }),
        ),
      );

    const write: TerminalServiceShape['write'] = (sessionName, data) =>
      Effect.gen(function* () {
        const state = sessions.get(sessionName);
        if (!state) {
          return yield* Effect.fail(
            new PanRpcError({ message: `No terminal session: ${sessionName}`, code: 'TERMINAL_NOT_FOUND' }),
          );
        }
        if (state.ptyProcess) {
          state.ptyProcess.write(data);
        } else {
          state.pendingInput.push(data);
        }
      });

    const resize: TerminalServiceShape['resize'] = (sessionName, cols, rows) =>
      Effect.gen(function* () {
        const state = sessions.get(sessionName);
        if (!state) {
          return yield* Effect.fail(
            new PanRpcError({ message: `No terminal session: ${sessionName}`, code: 'TERMINAL_NOT_FOUND' }),
          );
        }
        // Deferred spawn: if PTY not yet started, start it now with the resize dimensions.
        if (!state.ptyStarted) {
          startPty(state, cols, rows);
          return;
        }
        // Ignore no-op resizes.
        if (cols === state.lastCols && rows === state.lastRows) return;
        state.lastCols = cols;
        state.lastRows = rows;
        if (state.ptyProcess) {
          try { state.ptyProcess.resize(cols, rows); } catch { return; /* PTY dead */ }
          yield* resizeWindow(sessionName, cols, rows).pipe(
            Effect.catch(() => Effect.void),
          );
        }
      });

    const close: TerminalServiceShape['close'] = (sessionName) =>
      Effect.sync(() => {
        const state = sessions.get(sessionName);
        if (!state) return;
        // Do NOT kill the PTY — just remove from tracking. The PTY exits
        // naturally when pipes close; the tmux session survives independently.
        if (state.queue && state.queue.state._tag !== "Done") {
          Queue.endUnsafe(Queue.asEnqueue(state.queue));
        }
        sessions.delete(sessionName);
      });

    const streamSession: TerminalServiceShape['streamSession'] = (sessionName, cols, rows) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Ensure session exists and PTY is starting.
          if (!sessions.has(sessionName)) {
            sessions.set(sessionName, {
              sessionName,
              ptyProcess: null,
              ptyStarted: false,
              lastCols: cols,
              lastRows: rows,
              pendingInput: [],
              queue: null,
            });
          }
          const state = sessions.get(sessionName)!;

          const outputStream = Stream.callback<TerminalOutput, PanRpcError>((queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                state.queue = queue;
                // Start PTY if not already started.
                if (!state.ptyStarted) {
                  startPty(state, cols, rows);
                }
              }),
              () =>
                Effect.sync(() => {
                  // On stream end, remove queue reference but do NOT kill PTY.
                  if (state.queue === queue) {
                    state.queue = null;
                  }
                }),
            ),
          );

          return outputStream;
        }),
      );

    return { open, write, resize, close, streamSession };
  }),
);
