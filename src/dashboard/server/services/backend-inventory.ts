/**
 * Backend inventory (PAN-3917 FR-12, W6).
 *
 * The live list of agent panes, folded into the dashboard read model as
 * `BackendPane[]`. This replaces every persisted agent mirror: nothing here is
 * written to disk or to SQLite, and nothing is read from an agent state
 * directory. The terminal backend owns session liveness and state (D10), so we
 * read it and keep the answer in memory only.
 *
 * One source, chosen by the host's backend POLICY (PAN-3956 D8):
 *   - Herdr (the default): the adapter's `list()` for the snapshot, `events()`
 *     folded on top of it. When `list()` fails or reports unsupported, the
 *     last-known panes are served (or `[]` with no cache) and one warning is
 *     logged per failure streak — a Herdr host NEVER reads tmux, so a Herdr
 *     outage cannot make every agent look dead or alive by accident.
 *   - tmux (explicit policy, or no adapter registered): the tmux probe IS the
 *     inventory. It reads what `src/lib/agents/liveness.ts` reads: the managed
 *     tmux server's sessions and their panes. Issue and role come from the
 *     session name; the tmux adapter reports no metadata tokens (FR-3), so
 *     harness and model are `unknown` there. Both probe reads are killed
 *     after 10 s; a killed read rejects the inventory (PAN-6476).
 */

import { Effect } from 'effect';
import { terminalHandle } from '@overdeck/contracts';
import type {
  AgentRole,
  AgentState,
  BackendPane,
} from '@overdeck/contracts';
import { isUnsupported, type BackendEvent, type TerminalBackend, type Unsupported } from '../../../lib/terminal-backends/types.js';
import { resolveTerminalBackend } from '../../../lib/terminal-backends/registry.js';
import {
  hostTerminalBackendName,
  selectTerminalBackend,
  type TerminalBackendConfig,
} from '../../../lib/terminal-backends/select.js';
import { paneFromBackendSnapshot } from '../../../lib/overdeck/derived-issue-state.js';
import { settleWithin } from '../../../lib/time-limit.js';
import { BOUNDED_TMUX_CHILD } from '../../../lib/tmux-managed-server.js';

/** How long a pane may sit without output before the tmux fallback calls it idle. */
export const TMUX_IDLE_THRESHOLD_MS = 5 * 60_000;

/** One tmux session as the fallback probe sees it. */
export interface TmuxPaneProbe {
  /** Session name, e.g. `agent-pan-3917-review`. */
  readonly session: string;
  readonly dead: boolean;
  /** Epoch millis of the pane's last output; null when tmux did not report it. */
  readonly activityMs: number | null;
  readonly cwd?: string;
}

export interface BackendInventoryDeps {
  /**
   * Adapter to read. Pass `null` to force the tmux probe. Omitted in
   * production: the inventory selects and resolves the adapter itself.
   */
  readonly backend?: TerminalBackend | null;
  readonly listTmuxPanes?: () => Promise<readonly TmuxPaneProbe[]>;
  readonly now?: () => number;
  readonly idleThresholdMs?: number;
  readonly config?: TerminalBackendConfig;
}

// ─── session-name parsing (tmux fallback) ────────────────────────────────────

/**
 * `agent-pan-3917-review` → issue `PAN-3917`, role `review`. An operator
 * conversation (`conv-…`) carries no issue and no role (FR-5).
 */
const ROLE_SUFFIXES: ReadonlyArray<readonly [string, AgentRole]> = [
  ['-review', 'review'],
  ['-test', 'test'],
  ['-uat', 'uat'],
];

export interface ParsedSessionName {
  readonly issue?: string;
  readonly role: AgentRole;
}

/** Issue and role from a managed tmux session name. `null` for non-agent sessions. */
export function parseAgentSessionName(session: string): ParsedSessionName | null {
  const name = session.toLowerCase();
  if (name.startsWith('conv-')) return null;

  if (name.startsWith('strike-')) {
    return { issue: name.slice('strike-'.length).toUpperCase(), role: 'strike' };
  }
  if (name.startsWith('planning-')) {
    return { issue: name.slice('planning-'.length).toUpperCase(), role: 'plan' };
  }
  if (!name.startsWith('agent-')) return null;

  let rest = name.slice('agent-'.length);
  if (!rest) return null;

  // `agent-pan-3917-slot-2` is an item pane created by `pan spawn` (FR-5 `worker`).
  const slot = /^(.*)-slot-\d+$/.exec(rest);
  if (slot?.[1]) return { issue: slot[1].toUpperCase(), role: 'worker' };
  // `agent-pan-3920-worker-1` is a registered worker from `pan worker run` (PAN-3920).
  const worker = /^(.*)-worker-\d+$/.exec(rest);
  if (worker?.[1]) return { issue: worker[1].toUpperCase(), role: 'worker' };

  for (const [suffix, role] of ROLE_SUFFIXES) {
    if (rest.endsWith(suffix)) {
      rest = rest.slice(0, -suffix.length);
      return rest ? { issue: rest.toUpperCase(), role } : null;
    }
  }
  return { issue: rest.toUpperCase(), role: 'work' };
}

// ─── mapping ─────────────────────────────────────────────────────────────────

function tmuxProbeToPane(
  probe: TmuxPaneProbe,
  now: number,
  idleThresholdMs: number,
): BackendPane | null {
  const parsed = parseAgentSessionName(probe.session);
  if (!parsed) return null;

  let state: AgentState;
  let stateSince = probe.activityMs ?? now;
  if (probe.dead) {
    state = 'exited';
  } else if (probe.activityMs !== null && now - probe.activityMs > idleThresholdMs) {
    state = 'idle';
  } else {
    state = 'working';
    stateSince = probe.activityMs ?? now;
  }

  const pane: { -readonly [K in keyof BackendPane]: BackendPane[K] } = {
    id: probe.session,
    agentId: probe.session,
    role: parsed.role,
    // FR-3: the tmux adapter reports no metadata tokens.
    harness: 'unknown',
    model: 'unknown',
    state,
    stateSince,
    terminalId: terminalHandle(probe.session),
  };
  if (parsed.issue) pane.issue = parsed.issue;
  if (probe.cwd) pane.workspace = probe.cwd;
  return pane;
}

// ─── tmux fallback probe ─────────────────────────────────────────────────────

/**
 * PAN-6174: build the probes from one `list-panes -a` instead of one
 * `list-panes` per session. A listed session without a pane row reads dead,
 * as it did when its own `list-panes` failed.
 */
export function tmuxProbesFromPaneRows(sessionNames: readonly string[], rows: string): TmuxPaneProbe[] {
  const firstRow = new Map<string, string[]>();
  for (const line of rows.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [session = '', ...fields] = trimmed.split('\t');
    if (session && !firstRow.has(session)) firstRow.set(session, fields);
  }
  return sessionNames.map((session) => {
    const fields = firstRow.get(session);
    if (!fields) return { session, dead: true, activityMs: null };
    const [deadRaw = '', activityRaw = '', cwd = ''] = fields;
    const activitySeconds = Number.parseInt(activityRaw.trim(), 10);
    return {
      session,
      dead: deadRaw.trim() === '1',
      activityMs: Number.isFinite(activitySeconds) ? activitySeconds * 1000 : null,
      ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
    };
  });
}

/**
 * Today's liveness inventory: every managed tmux session and its first pane.
 * PAN-6476: both reads are killed after 10 s. A killed read rejects, so the inventory
 * reads as unanswered (PAN-6177 D-3), never as "no sessions" or "every pane dead";
 * any other failure keeps that meaning.
 */
async function probeTmuxPanes(): Promise<readonly TmuxPaneProbe[]> {
  // Imported here, not at module load: the dashboard reads the inventory
  // through the backend adapter, and only the fallback needs tmux.
  const { listSessions, tmuxExecAsync } = await import('../../../lib/tmux.js');
  const sessions = await Effect.runPromise(listSessions({ bounded: true }));
  if (sessions.length === 0) return [];
  let rows = '';
  try {
    const { stdout } = await tmuxExecAsync(
      ['-u', 'list-panes', '-a', '-F', '#{session_name}\t#{pane_dead}\t#{pane_activity}\t#{pane_current_path}'],
      { encoding: 'utf-8', ...BOUNDED_TMUX_CHILD },
    );
    rows = String(stdout);
  } catch (error) {
    if ((error as { killed?: unknown } | null)?.killed === true) throw error;
    rows = '';
  }
  return tmuxProbesFromPaneRows(sessions.map((session) => session.name), rows);
}

// ─── the inventory ───────────────────────────────────────────────────────────

/**
 * The adapter to read, or `null` when none is registered (nothing imported
 * `src/lib/terminal-backends/herdr.js`) — then the tmux probe answers. The
 * name is the host POLICY (`hostTerminalBackendName`: env → config.yaml →
 * default herdr), never an availability probe; tests may pass `config`.
 */
async function resolveBackend(deps: BackendInventoryDeps): Promise<TerminalBackend | null> {
  if (deps.backend !== undefined) return deps.backend;
  const name = deps.config
    ? (await selectTerminalBackend(deps.config)).backend
    : await hostTerminalBackendName();
  try {
    return resolveTerminalBackend(name);
  } catch {
    return null;
  }
}

/** True while the Herdr inventory is failing — one warning per failure streak. */
let inventoryDegraded = false;

/**
 * True while the Herdr inventory is failing: the panes served are the
 * last-known list (or `[]` when there is none), not a fresh answer. The read
 * model uses this to tell "no panes" from "no answer" (#4098), so a Herdr that
 * is not up yet at dashboard boot never reads as every agent dead.
 */
export function isBackendInventoryDegraded(): boolean {
  return inventoryDegraded;
}

/**
 * Every live agent pane. Under a Herdr policy the adapter is the only source:
 * a failed read serves the last-known panes, never tmux (PAN-3956 D8). Under a
 * tmux policy (or with no adapter registered) the tmux probe is the inventory.
 */
export async function listBackendPanes(
  deps: BackendInventoryDeps = {},
  previous?: BackendPaneCache,
): Promise<readonly BackendPane[]> {
  const now = (deps.now ?? Date.now)();
  const backend = await resolveBackend(deps);

  if (backend?.name === 'herdr') {
    const result = await Effect.runPromise(
      backend.list().pipe(Effect.catch((error) => Effect.succeed({ failed: String(error) }))),
    );
    if (!('failed' in result) && !isUnsupported(result)) {
      if (inventoryDegraded) {
        inventoryDegraded = false;
        console.log('[backend-inventory] herdr inventory restored');
      }
      return result.map((snapshot) => paneFromBackendSnapshot(snapshot, now, previous?.get(snapshot.paneId)));
    }
    const reason = 'failed' in result ? result.failed : (result as Unsupported).reason;
    if (!inventoryDegraded) {
      inventoryDegraded = true;
      console.warn(`[backend-inventory] herdr inventory unavailable (${reason}); serving last-known panes`);
    }
    return previous?.list() ?? [];
  }

  if (backend) {
    // An explicit non-herdr adapter that can list answers first.
    const result = await Effect.runPromise(
      backend.list().pipe(Effect.catch(() => Effect.succeed(null))),
    );
    if (result !== null && !isUnsupported(result)) {
      return result.map((snapshot) => paneFromBackendSnapshot(snapshot, now, previous?.get(snapshot.paneId)));
    }
  }

  // tmux policy (or no adapter registered): the tmux probe is the inventory.
  const probes = await (deps.listTmuxPanes ?? probeTmuxPanes)();
  const idleThresholdMs = deps.idleThresholdMs ?? TMUX_IDLE_THRESHOLD_MS;
  return probes
    .map((probe) => tmuxProbeToPane(probe, now, idleThresholdMs))
    .filter((pane): pane is BackendPane => pane !== null);
}

/** Same panes field for field. Every BackendPane field is a primitive, so === per key is exact (PAN-6439). */
export function panesEqual(a: BackendPane, b: BackendPane): boolean {
  if (a === b) return true;
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(aRec), ...Object.keys(bRec)]);
  for (const key of keys) if (aRec[key] !== bRec[key]) return false;
  return true;
}

/**
 * The snapshot plus the event stream folded on top of it. Events only ever
 * change the in-memory map — the whole point of FR-12 is that no copy of this
 * is written down.
 */
export class BackendPaneCache {
  private readonly panes = new Map<string, BackendPane>();

  constructor(initial: readonly BackendPane[] = []) {
    for (const pane of initial) this.panes.set(pane.id, pane);
  }

  list(): readonly BackendPane[] {
    return [...this.panes.values()];
  }

  forIssue(issueId: string): readonly BackendPane[] {
    const wanted = issueId.toUpperCase();
    return this.list().filter((pane) => pane.issue === wanted);
  }

  get(paneId: string): BackendPane | undefined {
    return this.panes.get(paneId);
  }

  /**
   * Fold one backend event into the cache and return the panes it actually
   * changed (PAN-6439): `[]` for a no-op, so the stream publishes exactly what
   * moved and never diffs or copies the whole map.
   */
  apply(event: BackendEvent, now = Date.now()): BackendPane[] {
    switch (event.kind) {
      case 'agent-state': {
        const pane = this.panes.get(event.paneId);
        if (!pane) return [];
        if (pane.state === event.state) return [];
        const updated: BackendPane = { ...pane, state: event.state, stateSince: now };
        this.panes.set(event.paneId, updated);
        return [updated];
      }
      case 'pane-created': {
        if (this.panes.has(event.paneId)) return [];
        const created: BackendPane = {
          id: event.paneId,
          harness: 'unknown',
          model: 'unknown',
          state: 'unknown',
          stateSince: now,
          terminalId: terminalHandle(event.terminalId ?? event.paneId),
          ...(event.agentId ? { agentId: event.agentId } : {}),
        };
        this.panes.set(event.paneId, created);
        return [created];
      }
      case 'pane-exited': {
        const pane = this.panes.get(event.paneId);
        // PAN-6439: an already-exited pane is a no-op (its stateSince is kept).
        if (!pane || pane.state === 'exited') return [];
        const updated: BackendPane = { ...pane, state: 'exited', stateSince: now };
        this.panes.set(event.paneId, updated);
        return [updated];
      }
      case 'metadata': {
        const pane = this.panes.get(event.paneId);
        if (!pane) return [];
        const next: { -readonly [K in keyof BackendPane]: BackendPane[K] } = { ...pane };
        if (event.tokens.issue) next.issue = event.tokens.issue;
        if (event.tokens.role) next.role = event.tokens.role;
        if (event.tokens.harness) next.harness = event.tokens.harness;
        if (event.tokens.model) next.model = event.tokens.model;
        if (event.agentId) next.agentId = event.agentId;
        if (panesEqual(pane, next)) return [];
        this.panes.set(event.paneId, next);
        return [next];
      }
      case 'workspace-closed': {
        const changed: BackendPane[] = [];
        for (const [id, pane] of this.panes) {
          if (pane.workspace === event.workspaceId && pane.state !== 'exited') {
            const updated: BackendPane = { ...pane, state: 'exited', stateSince: now };
            this.panes.set(id, updated);
            changed.push(updated);
          }
        }
        return changed;
      }
    }
  }
}

// ─── process-wide read door ──────────────────────────────────────────────────

let cache: BackendPaneCache | null = null;
let refreshedAt = 0;
let inFlight: Promise<readonly BackendPane[]> | null = null;
let eventStreamClose: (() => void) | null = null;
let paneListener: ((delta: BackendPaneDelta) => void) | null = null;

/** Panes that appeared or changed, and panes that left the inventory. */
export interface BackendPaneDelta {
  readonly changed: readonly BackendPane[];
  readonly removed: readonly string[];
}

/**
 * Subscribe to inventory changes (PAN-3917 FR-12). The read model fans these
 * out as `backend_pane.changed` / `backend_pane.removed`; nothing is stored.
 */
export function onBackendPanesChanged(fn: (delta: BackendPaneDelta) => void): void {
  paneListener = fn;
}

function publishDelta(previous: BackendPaneCache | null, next: BackendPaneCache): void {
  if (!paneListener) return;
  const before = new Map((previous?.list() ?? []).map((pane) => [pane.id, pane]));
  const changed: BackendPane[] = [];
  for (const pane of next.list()) {
    const prior = before.get(pane.id);
    before.delete(pane.id);
    if (!prior || !panesEqual(prior, pane)) changed.push(pane); // PAN-6439: no JSON diff
  }
  emitPaneDelta(changed, [...before.keys()]);
}

function emitPaneDelta(changed: readonly BackendPane[], removed: readonly string[]): void {
  if (!paneListener) return;
  if (changed.length === 0 && removed.length === 0) return;
  try {
    paneListener({ changed, removed });
  } catch (error) {
    console.warn(`[backend-inventory] pane listener failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * PAN-5091: the backend's connection edges. `lost` fires when an event stream
 * that was open ends (the server stopped, crashed or restarted). `restored`
 * fires once after a `lost`, on the first fresh, non-degraded snapshot taken
 * while a stream is open again (at the re-open, or at a later TTL refresh when
 * the re-open's snapshot was degraded). A stream blip fires both; the listener
 * decides what changed.
 */
export interface BackendConnectionListener {
  lost(): void;
  restored(): void;
}

let connectionListener: BackendConnectionListener | null = null;
/** A `lost` fired and its `restored` has not. */
let restorePending = false;

export function onBackendConnectionChange(listener: BackendConnectionListener | null): void {
  connectionListener = listener;
}

/** Fire `restored` when a loss is pending and the inventory is answering again. */
function notifyRestoredIfPending(): void {
  if (!restorePending || inventoryDegraded) return;
  restorePending = false;
  notifyConnection('restored');
}

function notifyConnection(edge: keyof BackendConnectionListener): void {
  try {
    connectionListener?.[edge]();
  } catch (error) {
    console.warn(`[backend-inventory] connection listener failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** How long a snapshot is served before another `list()` is issued. */
export const INVENTORY_TTL_MS = 5_000;

/** PAN-7164: how long one shared listing may run before it is given up. */
export const INVENTORY_READ_LIMIT_MS = 30_000;

/**
 * The read door every route and service uses. Serves the cached snapshot until
 * it ages out, then re-reads the backend. Concurrent callers share one read.
 */
export async function getBackendPanes(deps: BackendInventoryDeps = {}): Promise<readonly BackendPane[]> {
  const now = (deps.now ?? Date.now)();
  if (cache && now - refreshedAt < INVENTORY_TTL_MS) return cache.list();
  if (inFlight) return inFlight;

  inFlight = (async () => {
    try {
      const limitError = new Error('no answer');
      const panes = await settleWithin(listBackendPanes(deps, cache ?? undefined), INVENTORY_READ_LIMIT_MS, () => limitError)
        .catch((error: unknown) => {
          if (error !== limitError) throw error;
          return null;
        });
      if (panes === null) {
        // PAN-7164: like any failed read, a lost one serves the last-known panes; the next caller reads again.
        console.warn(`[backend-inventory] the pane listing did not answer within ${INVENTORY_READ_LIMIT_MS / 1000} s; serving last-known panes`);
        return cache?.list() ?? [];
      }
      const next = new BackendPaneCache(panes);
      publishDelta(cache, next);
      cache = next;
      refreshedAt = now;
      // A degraded snapshot at the re-open left the restore pending; this one may end it.
      if (eventStreamClose) notifyRestoredIfPending();
      return panes;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Panes whose `issue` token names this issue. */
export async function getBackendPanesForIssue(
  issueId: string,
  deps: BackendInventoryDeps = {},
): Promise<readonly BackendPane[]> {
  const wanted = issueId.toUpperCase();
  return (await getBackendPanes(deps)).filter((pane) => pane.issue === wanted);
}

/** True when a pane for this issue is live (not `exited`). */
export async function hasLiveBackendPane(issueId: string, deps: BackendInventoryDeps = {}): Promise<boolean> {
  return (await getBackendPanesForIssue(issueId, deps)).some((pane) => pane.state !== 'exited');
}

/** First delay before re-opening a failed or ended event stream; doubles per failure. */
export const EVENT_STREAM_RETRY_MIN_MS = 1_000;
/** Ceiling for the re-open backoff. The retry never gives up. */
export const EVENT_STREAM_RETRY_MAX_MS = 30_000;
/** An open that has not produced a stream by now is abandoned and retried. */
export const EVENT_STREAM_OPEN_TIMEOUT_MS = 15_000;
/** A stream that stayed open this long counts as healthy: the backoff starts over. */
export const EVENT_STREAM_STABLE_MS = 10_000;

type OpenedStream = Awaited<ReturnType<typeof openStreamOnce>>;

/** `backend.events()` as a promise: the stream, `unsupported`, or null on failure. */
function openStreamOnce(backend: TerminalBackend) {
  return Effect.runPromise(backend.events().pipe(Effect.catch(() => Effect.succeed(null))));
}

/**
 * `openStreamOnce` bounded by `EVENT_STREAM_OPEN_TIMEOUT_MS`: a server that
 * accepts the subscription but never acknowledges it must not leave the
 * re-open pending forever. A stream that arrives after the deadline is closed.
 */
async function openStreamWithDeadline(backend: TerminalBackend): Promise<OpenedStream | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const opening = openStreamOnce(backend);
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve('timeout');
    }, EVENT_STREAM_OPEN_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([opening, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
    if (timedOut) {
      void opening.then((late) => {
        if (late !== null && !isUnsupported(late)) late.close();
      }, () => {});
    }
  }
}

let inventoryStarted = false;
let streamGeneration = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelayMs = EVENT_STREAM_RETRY_MIN_MS;
let streamRetryWarned = false;

/**
 * Re-open the stream after `retryDelayMs` (1 s, 2 s, 4 s … capped at 30 s).
 * One warning per failure streak.
 */
function scheduleResubscribe(deps: BackendInventoryDeps, why: string): void {
  if (!inventoryStarted || retryTimer) return;
  const delay = retryDelayMs;
  retryDelayMs = Math.min(retryDelayMs * 2, EVENT_STREAM_RETRY_MAX_MS);
  if (!streamRetryWarned) {
    streamRetryWarned = true;
    console.warn(`[backend-inventory] pane event stream ${why}; re-opening with backoff (up to every `
      + `${EVENT_STREAM_RETRY_MAX_MS / 1000}s)`);
  }
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void openEventStream(deps, true).catch((error: unknown) => {
      scheduleResubscribe(deps, `could not be re-opened (${error instanceof Error ? error.message : String(error)})`);
    });
  }, delay);
  retryTimer.unref?.();
}

/**
 * Open the event stream and fold it into the cache. A stream that cannot be
 * opened (Herdr not up yet at dashboard boot) or that ends (Herdr restarted)
 * is re-opened with backoff; a backend that cannot stream at all is left to
 * the TTL refresh (PAN-3956 review finding 8).
 */
async function openEventStream(deps: BackendInventoryDeps, reopening: boolean): Promise<void> {
  if (!inventoryStarted) return;
  const backend = await resolveBackend(deps);
  if (!backend || !inventoryStarted) return;

  const stream = await openStreamWithDeadline(backend);
  if (stream === 'timeout') {
    scheduleResubscribe(deps, `was not acknowledged within ${EVENT_STREAM_OPEN_TIMEOUT_MS / 1000}s`);
    return;
  }
  if (stream !== null && isUnsupported(stream)) return;
  if (!inventoryStarted) {
    stream?.close();
    return;
  }
  if (stream === null) {
    scheduleResubscribe(deps, 'could not be opened');
    return;
  }

  if (reopening) {
    // Events were missed while the stream was down: fold onto a fresh snapshot.
    // Taken before the stream is published, and the stream is closed if it
    // fails, so a failed re-open never leaves a subscription nobody reads.
    refreshedAt = 0;
    try {
      await getBackendPanes(deps);
    } catch (error) {
      stream.close();
      throw error;
    }
    if (!inventoryStarted) {
      stream.close();
      return;
    }
    notifyRestoredIfPending();
  }
  const generation = ++streamGeneration;
  eventStreamClose = () => stream.close();
  const openedAt = Date.now();
  void (async () => {
    try {
      for await (const event of stream.events) {
        retryDelayMs = EVENT_STREAM_RETRY_MIN_MS;
        streamRetryWarned = false;
        if (!cache) continue;
        // PAN-6439: publish exactly the panes this event changed; no map copies, no JSON diff.
        const changed = cache.apply(event);
        if (changed.length > 0) emitPaneDelta(changed, []);
      }
    } catch (error) {
      console.warn(`[backend-inventory] event stream ended: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      // However the reader stopped, the subscription is released (idempotent).
      stream.close();
    }
    // Stopped, or superseded by a newer stream: nothing to re-open.
    if (generation !== streamGeneration || !inventoryStarted) return;
    eventStreamClose = null;
    restorePending = true;
    notifyConnection('lost');
    if (Date.now() - openedAt >= EVENT_STREAM_STABLE_MS) {
      // A stream that held (even a quiet one) resets the backoff and the warning.
      retryDelayMs = EVENT_STREAM_RETRY_MIN_MS;
      streamRetryWarned = false;
    }
    scheduleResubscribe(deps, 'ended');
  })();
}

/**
 * Take the first snapshot and open the backend event stream. Idempotent; a
 * backend that cannot stream events is left to the TTL refresh.
 */
export async function startBackendInventory(deps: BackendInventoryDeps = {}): Promise<void> {
  if (inventoryStarted) return;
  inventoryStarted = true;
  await getBackendPanes(deps);
  await openEventStream(deps, false).catch((error: unknown) => {
    scheduleResubscribe(deps, `could not be opened (${error instanceof Error ? error.message : String(error)})`);
  });
}

export function stopBackendInventory(): void {
  inventoryStarted = false;
  streamGeneration++;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  retryDelayMs = EVENT_STREAM_RETRY_MIN_MS;
  streamRetryWarned = false;
  eventStreamClose?.();
  eventStreamClose = null;
}

/** Test seam: drop the process-wide cache. */
export function _resetBackendInventoryForTests(): void {
  cache = null;
  inventoryDegraded = false;
  refreshedAt = 0;
  inFlight = null;
  stopBackendInventory();
  paneListener = null;
  connectionListener = null;
  restorePending = false;
}
