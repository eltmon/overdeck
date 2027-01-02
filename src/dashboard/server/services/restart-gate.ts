/**
 * Restart Gate (PAN-3729) — by default a voluntary dashboard restart waits for
 * an approval (banner or `pan restart approve`), because open pages and terminals
 * lose their connection for a moment; conversations go on.
 *
 * A *voluntary* restart is one a requester asks for: the post-merge deploy
 * script, `pan reload`, or bare `pan restart`. An *involuntary* restart (crash
 * recovery, watchdog respawn, the supervisor's own `POST /restart-dashboard`)
 * is never gated — gating it would deadlock the mechanism an approved restart
 * uses to actually restart.
 *
 * Requesters register through `POST /api/restart-gate/requests` every 5s and
 * block until the operator approves. One approval opens one *epoch*: the
 * snapshot of request ids taken at approval. Exactly one requester in that
 * epoch *claims* the restart; every other member is *satisfied* by it once the
 * fresh server boots.
 *
 * A waiting `pan reload` replaced by a newer one leaves through
 * `POST /api/restart-gate/withdraw`, which drops its request only while it is
 * outside an epoch, so an approval is never discarded (PAN-4888).
 *
 * ── Doors ──────────────────────────────────────────────────────────────────
 * This module is the ONE read door and the ONE write door for gate state. No
 * route handler, CLI, or script reads or writes it.
 *
 * PAN-3917 D2: the gate is an in-memory request map. There is no claim store
 * on disk. A restart therefore starts the map empty — which is correct, not a
 * loss: a requester polls every 5s and simply re-registers against the fresh
 * server, and an involuntary restart was never gated in the first place. The
 * gate is runtime-plane state, never canonical, never mirrored, never written
 * to the event log.
 *
 * The operator restart hold (PAN-5007) is not gate state: it is a file the CLI
 * owns (`src/lib/restart-hold.ts`). The gate reads it on every read and sweep
 * and adds it to the published snapshot as `restartHold`, so the banner learns
 * of a new hold or a release within one 5s sweep. Every claim reads it fresh
 * and is refused while it is active, so a hold set after an approval still
 * stops that restart (PAN-5057).
 *
 * ── Expiry rules ───────────────────────────────────────────────────────────
 * - A pending request not refreshed for 20s expires (a poll IS the refresh).
 * - A claim not completed within 5 minutes lapses; the epoch falls back to
 *   `approved` and the next poller may claim it. This covers a claimant that
 *   died between claiming and restarting.
 * - An unclaimed epoch whose members have ALL expired is dropped, so the gate
 *   cannot wedge in `approved` forever with nobody left to claim it. This is
 *   the post-approval twin of "approve when every request has already expired
 *   → clear the gate, restart nothing". That drop records `lastOutcome` on the
 *   projection for 15s so the banner can say the approval restarted nothing
 *   instead of silently vanishing (PAN-3731).
 * - Satisfied ids are served to late polls for 10 minutes, then pruned.
 */

import type {
  RestartGateKind,
  RestartGateOutcome,
  RestartGateRequest,
  RestartGateSnapshot,
  RestartHold,
} from '@overdeck/contracts';

import { isRestartHoldActive, readRestartHold } from '../../../lib/restart-hold.js';

// ─── Constants (pinned by the PAN-3729 wire contract) ────────────────────────

/** A pending request not refreshed within this window expires. */
export const REQUEST_TTL_MS = 20_000;
/** A claim not completed within this window lapses back to `approved`. */
export const CLAIM_LAPSE_MS = 5 * 60_000;
/** Satisfied requester ids are served to late polls for this long. */
export const SATISFIED_TTL_MS = 10 * 60_000;
/** How often the server prunes expired requests so the banner self-clears. */
export const SWEEP_INTERVAL_MS = 5_000;
/**
 * How long the projection carries `lastOutcome` (PAN-3731 — not part of the
 * pinned PAN-3729 wire contract). Long enough for a browser to receive the
 * event and show its short notice, short enough that a late connect does not
 * see a stale one.
 */
export const OUTCOME_TTL_MS = 15_000;

// ─── State shapes ────────────────────────────────────────────────────────────

/** A live request plus the refresh clock the wire contract does not carry. */
export interface StoredRestartRequest extends RestartGateRequest {
  /** Bumped by every poll; drives the 20s TTL. */
  lastSeenAt: string;
}

/** One approval cycle. At most one restart happens per epoch. */
export interface RestartGateEpoch {
  id: string;
  /** Request ids captured at approval — the set this restart will satisfy. */
  requesterIds: string[];
  approvedAt: string;
  claimedBy?: string;
  claimedAt?: string;
}

export interface RestartGateState {
  version: 1;
  pending: StoredRestartRequest[];
  epoch: RestartGateEpoch | null;
  satisfied: Array<{ requesterId: string; satisfiedAt: string }>;
  /** Set when an epoch ended without restarting anything (PAN-3731). */
  lastOutcome?: RestartGateOutcome;
}

export type RestartGateStatus = RestartGateSnapshot['status'];

/** What a poll (`POST /api/restart-gate/requests`) answers. */
export interface RestartGatePollResult {
  status: RestartGateStatus | 'satisfied';
  mayClaim: boolean;
  pendingCount: number;
}

export interface RestartGateClaimResult {
  granted: boolean;
  status: RestartGateStatus;
  /** Set when the claim was refused because the operator restart hold is active (PAN-5057). */
  restartHold?: RestartHold;
}

export interface RestartGateWithdrawResult {
  withdrawn: boolean;
  status: RestartGateStatus | 'satisfied';
}

export interface RestartGateRequestInput {
  requesterId: string;
  kind: RestartGateKind;
  reason: string;
  builtSha?: string;
}

export function emptyRestartGateState(): RestartGateState {
  return { version: 1, pending: [], epoch: null, satisfied: [] };
}

// ─── Pure state machine (exported for tests) ─────────────────────────────────

function millis(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** True while the epoch's claim is held and has not lapsed. */
function hasLiveClaim(epoch: RestartGateEpoch | null, nowMs: number): boolean {
  if (!epoch?.claimedBy || !epoch.claimedAt) return false;
  return nowMs - millis(epoch.claimedAt) < CLAIM_LAPSE_MS;
}

/**
 * Drops everything the clock has invalidated. Called on EVERY read and every
 * mutation, so a caller never has to remember to prune first.
 */
export function pruneRestartGateState(state: RestartGateState, nowMs: number): RestartGateState {
  const pending = state.pending.filter((request) => nowMs - millis(request.lastSeenAt) < REQUEST_TTL_MS);
  const satisfied = state.satisfied.filter((entry) => nowMs - millis(entry.satisfiedAt) < SATISFIED_TTL_MS);

  let lastOutcome = state.lastOutcome;
  if (lastOutcome && nowMs - millis(lastOutcome.at) >= OUTCOME_TTL_MS) lastOutcome = undefined;

  let epoch = state.epoch;
  if (epoch && !hasLiveClaim(epoch, nowMs)) {
    // Every member of an unclaimed (or lapsed) epoch is gone — nobody is left
    // to claim it, so the epoch must not outlive them and block later requests.
    const livePending = new Set(pending.map((request) => request.requesterId));
    if (!epoch.requesterIds.some((id) => livePending.has(id))) {
      epoch = null;
      // An approval opened this epoch and it died with nobody to perform the
      // restart, so the operator's click restarted nothing. Record that, or
      // the banner would just vanish and read as a broken button (PAN-3731).
      lastOutcome = { type: 'pruned-unclaimed', at: new Date(nowMs).toISOString() };
    }
  }

  return {
    version: state.version,
    pending,
    satisfied,
    epoch,
    ...(lastOutcome === undefined ? {} : { lastOutcome }),
  };
}

/** The single place gate status is derived — used by every read and mutation. */
export function deriveRestartGateStatus(state: RestartGateState, nowMs: number): RestartGateStatus {
  if (state.epoch) return hasLiveClaim(state.epoch, nowMs) ? 'claimed' : 'approved';
  return state.pending.length > 0 ? 'pending' : 'idle';
}

/**
 * The operator-facing projection — the `GET /api/restart-gate` body, minus the
 * `restartHold` field that `publish` adds (PAN-5007).
 */
export function toRestartGateSnapshot(state: RestartGateState, nowMs: number): RestartGateSnapshot {
  return {
    status: deriveRestartGateStatus(state, nowMs),
    pending: state.pending.map((request) => ({
      requesterId: request.requesterId,
      kind: request.kind,
      reason: request.reason,
      ...(request.builtSha === undefined ? {} : { builtSha: request.builtSha }),
      requestedAt: request.requestedAt,
    })),
    ...(state.lastOutcome === undefined ? {} : { lastOutcome: state.lastOutcome }),
  };
}

/**
 * Upsert + poll + TTL refresh in one step.
 *
 * A requester already marked satisfied is answered without being re-added:
 * its restart happened, so it must exit rather than start a new cycle.
 */
export function upsertRestartRequest(
  state: RestartGateState,
  input: RestartGateRequestInput,
  nowMs: number,
): { state: RestartGateState; result: RestartGatePollResult } {
  const pruned = pruneRestartGateState(state, nowMs);
  const nowIso = new Date(nowMs).toISOString();

  if (pruned.satisfied.some((entry) => entry.requesterId === input.requesterId)) {
    return {
      state: pruned,
      result: { status: 'satisfied', mayClaim: false, pendingCount: pruned.pending.length },
    };
  }

  const existing = pruned.pending.find((request) => request.requesterId === input.requesterId);
  const upserted: StoredRestartRequest = {
    requesterId: input.requesterId,
    kind: input.kind,
    reason: input.reason,
    ...(input.builtSha === undefined ? {} : { builtSha: input.builtSha }),
    requestedAt: existing?.requestedAt ?? nowIso,
    lastSeenAt: nowIso,
  };
  const pending = existing
    ? pruned.pending.map((request) => (request.requesterId === input.requesterId ? upserted : request))
    : [...pruned.pending, upserted];
  const next: RestartGateState = { ...pruned, pending };

  const gateStatus = deriveRestartGateStatus(next, nowMs);
  const inEpoch = next.epoch?.requesterIds.includes(input.requesterId) ?? false;

  // A request that arrives after approval is NOT part of the open epoch — it
  // waits for the next cycle and reads as plain `pending`.
  if (!inEpoch) {
    return { state: next, result: { status: 'pending', mayClaim: false, pendingCount: pending.length } };
  }
  if (gateStatus === 'claimed') {
    return {
      state: next,
      result: {
        status: 'claimed',
        mayClaim: next.epoch?.claimedBy === input.requesterId,
        pendingCount: pending.length,
      },
    };
  }
  return { state: next, result: { status: 'approved', mayClaim: true, pendingCount: pending.length } };
}

/**
 * Operator approval. Opens one epoch over every live request.
 *
 * When every request has already expired there is nothing to restart for, so
 * the gate is simply cleared — approving must never trigger a bare restart.
 * Re-approving an open epoch is a no-op so a double-click cannot widen it.
 */
export function approveRestartGate(
  state: RestartGateState,
  nowMs: number,
): { state: RestartGateState; result: { approved: true; pendingCount: number } } {
  const pruned = pruneRestartGateState(state, nowMs);

  if (pruned.epoch) {
    return { state: pruned, result: { approved: true, pendingCount: pruned.pending.length } };
  }
  if (pruned.pending.length === 0) {
    return {
      state: { ...pruned, epoch: null },
      result: { approved: true, pendingCount: 0 },
    };
  }

  const nowIso = new Date(nowMs).toISOString();
  const epoch: RestartGateEpoch = {
    id: `epoch-${nowMs}`,
    requesterIds: pruned.pending.map((request) => request.requesterId),
    approvedAt: nowIso,
  };
  return { state: { ...pruned, epoch }, result: { approved: true, pendingCount: pruned.pending.length } };
}

/**
 * Grant the exclusive right to perform the restart.
 *
 * Atomic by construction: the state transition is synchronous, so two
 * concurrent claims are serialized by the event loop and exactly one wins.
 * A claimant re-claiming its own live claim is granted again, so a retry after
 * a dropped response is safe. While the operator restart hold is active
 * (PAN-5057) every claim is refused and the state is left as pruned.
 */
export function claimRestartGate(
  state: RestartGateState,
  requesterId: string,
  nowMs: number,
  activeHold: RestartHold | null = null,
): { state: RestartGateState; result: RestartGateClaimResult } {
  const pruned = pruneRestartGateState(state, nowMs);
  const epoch = pruned.epoch;

  // PAN-5057: a hold set after approval must stop the restart too. Refuse
  // without touching the epoch, so the requester keeps polling and claims
  // after `pan restart release` with no second approval.
  if (activeHold && isRestartHoldActive(activeHold, nowMs)) {
    return {
      state: pruned,
      result: { granted: false, status: deriveRestartGateStatus(pruned, nowMs), restartHold: activeHold },
    };
  }

  if (!epoch || !epoch.requesterIds.includes(requesterId)) {
    return { state: pruned, result: { granted: false, status: deriveRestartGateStatus(pruned, nowMs) } };
  }
  if (hasLiveClaim(epoch, nowMs) && epoch.claimedBy !== requesterId) {
    return { state: pruned, result: { granted: false, status: 'claimed' } };
  }

  const claimed: RestartGateEpoch = {
    ...epoch,
    claimedBy: requesterId,
    claimedAt: new Date(nowMs).toISOString(),
  };
  return { state: { ...pruned, epoch: claimed }, result: { granted: true, status: 'claimed' } };
}

/**
 * PAN-4888: a waiting `pan reload` replaced by a newer one leaves the gate.
 * Synchronous like approve, so the two are serialized: a request already in
 * the open epoch is never withdrawn, and an approval is never discarded.
 */
export function withdrawRestartRequest(
  state: RestartGateState,
  requesterId: string,
  nowMs: number,
): { state: RestartGateState; result: RestartGateWithdrawResult } {
  const pruned = pruneRestartGateState(state, nowMs);
  if (pruned.satisfied.some((entry) => entry.requesterId === requesterId)) {
    return { state: pruned, result: { withdrawn: false, status: 'satisfied' } };
  }
  if (pruned.epoch?.requesterIds.includes(requesterId)) {
    return { state: pruned, result: { withdrawn: false, status: deriveRestartGateStatus(pruned, nowMs) } };
  }
  const next = { ...pruned, pending: pruned.pending.filter((request) => request.requesterId !== requesterId) };
  return { state: next, result: { withdrawn: true, status: deriveRestartGateStatus(next, nowMs) } };
}

/**
 * The dashboard's own restart button is implicit approval (PAN-3729 §2.4).
 *
 * Every live request is folded into an epoch claimed by the UI, so the boot
 * that follows marks them satisfied and unblocks the requesters instead of
 * leaving them waiting for an approval that already happened.
 */
export function satisfyRestartGateForDirectRestart(
  state: RestartGateState,
  nowMs: number,
  claimedBy: string,
): RestartGateState {
  const pruned = pruneRestartGateState(state, nowMs);
  const nowIso = new Date(nowMs).toISOString();
  return {
    ...pruned,
    epoch: {
      id: `epoch-${nowMs}`,
      requesterIds: pruned.pending.map((request) => request.requesterId),
      approvedAt: nowIso,
      claimedBy,
      claimedAt: nowIso,
    },
  };
}

export interface RestartGateDeps {
  now?: () => number;
  /** Publishes the projection to the read model; defaults to the event store. */
  emit?: (snapshot: RestartGateSnapshot) => void;
  /** Reads the operator restart hold (PAN-5007); defaults to the hold file. */
  readHold?: () => Promise<RestartHold | null>;
}

export interface RestartGate {
  request(input: RestartGateRequestInput): Promise<RestartGatePollResult>;
  claim(requesterId: string): Promise<RestartGateClaimResult>;
  /** Drop a request that is outside an epoch (PAN-4888). */
  withdraw(requesterId: string): Promise<RestartGateWithdrawResult>;
  approve(): Promise<{ approved: true; pendingCount: number }>;
  read(): Promise<RestartGateSnapshot>;
  /** Implicit approval taken by the dashboard's own restart button. */
  satisfyForDirectRestart(claimedBy: string): Promise<void>;
  /** Prune expired requests and republish if the projection changed. */
  sweep(): Promise<RestartGateSnapshot>;
}

function emitThroughEventStore(snapshot: RestartGateSnapshot): void {
  void (async () => {
    try {
      const { getEventStore } = await import('../event-store.js');
      // emitOnly, never append: the gate is runtime-plane, so it fans out to
      // live subscribers without entering the durable event log.
      getEventStore().emitOnly({
        type: 'restart_gate.changed',
        timestamp: new Date().toISOString(),
        payload: snapshot,
      });
    } catch {
      // Event store not ready yet — the next mutation or sweep republishes.
    }
  })();
}

export function createRestartGate(deps: RestartGateDeps = {}): RestartGate {
  const now = deps.now ?? (() => Date.now());
  const emit = deps.emit ?? emitThroughEventStore;
  const readHold = deps.readHold ?? (() => readRestartHold());

  let state: RestartGateState = emptyRestartGateState();
  let lastPublished: string | null = null;
  let hold: RestartHold | null = null;

  /** Re-read the hold. A failed read keeps the last value rather than failing the sweep. */
  async function refreshHold(): Promise<void> {
    try {
      hold = await readHold();
    } catch (error) {
      console.error('[restart-gate] Reading the restart hold failed:', error);
    }
  }

  function publish(): RestartGateSnapshot {
    const nowMs = now();
    const activeHold = hold && isRestartHoldActive(hold, nowMs) ? hold : null;
    const snapshot: RestartGateSnapshot = {
      ...toRestartGateSnapshot(state, nowMs),
      ...(activeHold ? { restartHold: activeHold } : {}),
    };
    const serialized = JSON.stringify(snapshot);
    if (serialized !== lastPublished) {
      lastPublished = serialized;
      emit(snapshot);
    }
    return snapshot;
  }

  function mutate<T>(
    apply: (current: RestartGateState, nowMs: number) => { state: RestartGateState; result: T },
  ): T {
    const { state: next, result } = apply(state, now());
    state = next;
    publish();
    return result;
  }

  return {
    request: async (input) => mutate((current, nowMs) => upsertRestartRequest(current, input, nowMs)),
    claim: async (requesterId) => {
      // PAN-5057: read the hold fresh — the cached one can be 5s old, which is
      // exactly the window this check closes. A failed read refuses (fails closed).
      let claimHold: RestartHold | null;
      try {
        claimHold = await readHold();
        hold = claimHold;
      } catch (error) {
        console.error('[restart-gate] Reading the restart hold failed; refusing the claim:', error);
        return mutate((current, nowMs) => {
          const pruned = pruneRestartGateState(current, nowMs);
          return { state: pruned, result: { granted: false, status: deriveRestartGateStatus(pruned, nowMs) } };
        });
      }
      return mutate((current, nowMs) => claimRestartGate(current, requesterId, nowMs, claimHold));
    },
    withdraw: async (requesterId) => mutate((current, nowMs) => withdrawRestartRequest(current, requesterId, nowMs)),
    approve: async () => mutate((current, nowMs) => approveRestartGate(current, nowMs)),
    read: async () => {
      await refreshHold();
      state = pruneRestartGateState(state, now());
      return publish();
    },
    satisfyForDirectRestart: async (claimedBy) => {
      mutate((current, nowMs) => ({
        state: satisfyRestartGateForDirectRestart(current, nowMs, claimedBy),
        result: undefined,
      }));
    },
    sweep: async () => {
      await refreshHold();
      state = pruneRestartGateState(state, now());
      return publish();
    },
  };
}

// ─── Singleton ───────────────────────────────────────────────────────────────

let sharedGate: RestartGate | null = null;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

/** The one gate instance every route and boot step shares. */
export function getRestartGate(): RestartGate {
  if (!sharedGate) sharedGate = createRestartGate();
  return sharedGate;
}

/**
 * Prune expired requests on a timer.
 *
 * Reads alone cannot clear the banner: a requester that dies simply stops
 * polling, so without this nothing would ever re-publish the shrunken
 * projection to the dashboard.
 */
export function startRestartGateSweep(
  gate: RestartGate,
  deps: { setIntervalFn?: typeof setInterval } = {},
): ReturnType<typeof setInterval> {
  const setIntervalFn = deps.setIntervalFn ?? setInterval;
  const timer = setIntervalFn(() => {
    void gate.sweep().catch((error: unknown) => {
      console.error('[restart-gate] Sweep failed:', error);
    });
  }, SWEEP_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

/** Publish the empty projection and start the sweep. */
export async function initRestartGate(
  deps: { setIntervalFn?: typeof setInterval } = {},
): Promise<void> {
  const gate = getRestartGate();
  await gate.read();
  if (sweepTimer) return;
  sweepTimer = startRestartGateSweep(gate, deps);
}
