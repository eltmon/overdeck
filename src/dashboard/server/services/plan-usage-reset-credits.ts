/**
 * PAN-6058: the Codex reset-credits overlay (D-4, D-3a).
 *
 * Codex reports banked reset credits only through the app-server's
 * `account/rateLimits/read`, so they are read by a short-lived app-server
 * (`../../../lib/plan-usage/codex-account-rpc.ts`) at most once per
 * `maxAgeMs`, when `POST /api/plan-usage/refresh` runs (widget mount, refresh
 * button) and after a redeem. Never on the service's background timer.
 *
 * The credits are bound to the native login they were read for: a changed or
 * non-OAuth login clears them. The rate limits from the same reading are
 * written as the live drop `codex-reset-credit.json`, which the service merges
 * on its next tick like any Codex drop. A failed read keeps the old overlay;
 * credits are an extra and never surface an error. The refresh never rejects.
 *
 * `redeemCodexResetCredit` (D-3, D-3a) consumes one Codex credit for the
 * operator's confirmed click: one redeem at a time, at most one consume per
 * idempotency key (an in-flight key shares its promise; a completed key
 * answers from memory for 10 minutes; a transport failure stores nothing,
 * so the retry sends the same key and the backend answers alreadyRedeemed
 * if the first call went through), and only for the login whose count the
 * dialog showed. Fixture mode never reaches the app-server.
 */
import type { PlanUsageSnapshot } from '@overdeck/contracts';
import {
  consumeCodexResetCredit,
  readCodexAccountRateLimits,
  type CodexAccountReading,
  type CodexRedeemOutcome,
} from '../../../lib/plan-usage/codex-account-rpc.js';
import { readNativeCodexToken, type NativeCodexToken } from '../../../lib/plan-usage/codex.js';
import { writeLiveDrop } from '../../../lib/plan-usage/live-drop.js';
import { CODEX_RESET_CREDIT_DROP } from './plan-usage-files.js';
import {
  getPlanUsageSnapshot,
  isPlanUsageFixtureMode,
  publishPlanUsageOverride,
  refreshPlanUsage,
} from './plan-usage-service.js';
import {
  getCodexResetCreditsOverlayState,
  setCodexResetCreditsOverlayState,
} from './plan-usage-reset-credits-state.js';

export { getCodexResetCreditsOverlay } from './plan-usage-reset-credits-state.js';
export { CODEX_RESET_CREDIT_DROP };

/** The refresh route's trigger keeps credits at most this old while someone looks. */
export const CODEX_RESET_CREDITS_MAX_AGE_MS = 5 * 60_000;

export interface PlanUsageResetCreditsDeps {
  readToken: () => Promise<NativeCodexToken | null>;
  readAccount: () => Promise<CodexAccountReading>;
  writeDrop: (fileName: string, payload: unknown) => Promise<void>;
  republish: () => Promise<unknown>;
  isFixtureMode: () => boolean;
  now: () => number;
  consume: (idempotencyKey: string) => Promise<CodexRedeemOutcome>;
  getSnapshot: () => PlanUsageSnapshot | null;
  publishOverride: (snapshot: PlanUsageSnapshot) => unknown;
}

const defaultDeps: PlanUsageResetCreditsDeps = {
  readToken: readNativeCodexToken,
  readAccount: () => readCodexAccountRateLimits(),
  writeDrop: (fileName, payload) => writeLiveDrop(fileName, payload),
  republish: () => refreshPlanUsage({ manual: false }),
  isFixtureMode: isPlanUsageFixtureMode,
  now: Date.now,
  consume: (idempotencyKey) => consumeCodexResetCredit(idempotencyKey),
  getSnapshot: getPlanUsageSnapshot,
  publishOverride: publishPlanUsageOverride,
};

let deps: PlanUsageResetCreditsDeps = defaultDeps;
let lastReadAt = Number.NEGATIVE_INFINITY;
let inFlight: Promise<void> | null = null;

/** The login identity the overlay is bound to; null when the native login is not OAuth. */
export function codexLoginIdentity(token: NativeCodexToken | null): string | null {
  if (token === null || token.mode !== 'oauth') return null;
  return token.accountId ?? token.email ?? 'oauth';
}

/** Forget the stored credits and republish, so a different login never shows them. */
export function clearCodexResetCreditsOverlay(): void {
  setCodexResetCreditsOverlayState(null);
  lastReadAt = Number.NEGATIVE_INFINITY;
  void deps.republish().catch(() => undefined);
}

async function readOnce(identity: string): Promise<void> {
  lastReadAt = deps.now();
  try {
    const reading = await deps.readAccount();
    setCodexResetCreditsOverlayState(reading.resetCredits
      ? { identity, credits: reading.resetCredits, readAt: deps.now() }
      : null);
    if (reading.rawRateLimits !== null) await deps.writeDrop(CODEX_RESET_CREDIT_DROP, reading.rawRateLimits);
    void deps.republish().catch(() => undefined);
  } catch {
    // Credits are an extra: keep the old overlay and surface nothing.
  }
}

/**
 * Read the native Codex login's reset credits unless a read ran less than
 * `maxAgeMs` ago or one is in flight (shared). Resolves; never rejects.
 */
export async function refreshCodexResetCredits({ maxAgeMs = CODEX_RESET_CREDITS_MAX_AGE_MS }: { maxAgeMs?: number } = {}): Promise<void> {
  try {
    if (deps.isFixtureMode()) return;
    const identity = codexLoginIdentity(await deps.readToken());
    const stored = getCodexResetCreditsOverlayState();
    if (identity === null) {
      if (stored !== null) clearCodexResetCreditsOverlay();
      return;
    }
    if (stored !== null && stored.identity !== identity) clearCodexResetCreditsOverlay();
    if (inFlight) return await inFlight;
    if (deps.now() - lastReadAt < maxAgeMs) return;
    const run = readOnce(identity).finally(() => {
      if (inFlight === run) inFlight = null;
    });
    inFlight = run;
    await run;
  } catch {
    // Reading the token failed: leave the overlay as it is.
  }
}

// ─── Redeem (WI-13) ──────────────────────────────────────────────────────────

export interface RedeemResult {
  outcome: CodexRedeemOutcome;
  message: string;
}

/** The redeem was refused before any consume: wrong or changed login. */
export class RedeemLoginError extends Error {}
/** The app-server did not answer; nothing is stored, so the retry reuses the key. */
export class RedeemTransportError extends Error {}

export const REDEEM_MESSAGES: Record<CodexRedeemOutcome, string> = {
  reset: 'Reset applied. Your Codex windows have cleared.',
  nothingToReset: 'Nothing to reset right now.',
  noCredit: 'No reset credit is left on this account.',
  alreadyRedeemed: 'That reset was already applied.',
};
export const REDEEM_REMEMBER_MS = 10 * 60_000;
/** Re-read after a reset at +1 s, +3 s and +7 s, stopping once the count drops or the windows change. */
export const REDEEM_REREAD_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000];

let redeemChain: Promise<unknown> = Promise.resolve();
const redeemInFlight = new Map<string, Promise<RedeemResult>>();
const redeemDone = new Map<string, { result: RedeemResult; at: number }>();
const fixtureKeys = new Set<string>();

function result(outcome: CodexRedeemOutcome): RedeemResult {
  return { outcome, message: REDEEM_MESSAGES[outcome] };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** codex:native's window percentages in the published snapshot, by window id. */
function nativeWindowKey(windows: ReadonlyArray<{ id: string; usedPercent: number }> | undefined): string {
  return JSON.stringify((windows ?? []).map((window) => [window.id, window.usedPercent]).sort());
}

function publishedNativeWindows(): string {
  const account = deps.getSnapshot()?.providers.find((p) => p.id === 'codex')?.accounts.find((a) => a.key === 'codex:native');
  return nativeWindowKey(account?.windows);
}

/** Fixture mode: one credit fewer on the published fixture; never the app-server. */
function fixtureRedeem(idempotencyKey: string): RedeemResult {
  if (fixtureKeys.has(idempotencyKey)) return result('alreadyRedeemed');
  const snapshot = deps.getSnapshot();
  const native = snapshot?.providers.find((p) => p.id === 'codex')?.accounts.find((a) => a.key === 'codex:native');
  const credits = native?.resetCredits ?? null;
  if (!snapshot || !credits || credits.availableCount <= 0) return result('noCredit');
  fixtureKeys.add(idempotencyKey);
  let taken = false;
  const options = credits.options.map((option) => {
    if (taken || option.availableCount <= 0) return option;
    taken = true;
    return { ...option, availableCount: option.availableCount - 1 };
  }).filter((option) => option.availableCount > 0);
  const next = { ...credits, availableCount: credits.availableCount - 1, options };
  deps.publishOverride({
    ...snapshot,
    providers: snapshot.providers.map((p) => (p.id !== 'codex' ? p : {
      ...p,
      accounts: p.accounts.map((a) => (a.key === 'codex:native' ? { ...a, resetCredits: next } : a)),
    })),
  });
  return result('reset');
}

/** After a reset, re-read until the count drops or the windows change (at most three reads). */
async function rereadAfterRedeem(identity: string, countBefore: number, windowsBefore: string): Promise<void> {
  for (const delay of REDEEM_REREAD_DELAYS_MS) {
    await sleep(delay);
    try {
      lastReadAt = deps.now();
      const reading = await deps.readAccount();
      if (reading.resetCredits) setCodexResetCreditsOverlayState({ identity, credits: reading.resetCredits, readAt: deps.now() });
      if (reading.rawRateLimits !== null) await deps.writeDrop(CODEX_RESET_CREDIT_DROP, reading.rawRateLimits);
      const dropped = reading.resetCredits !== null && reading.resetCredits.availableCount < countBefore;
      const windowsChanged = reading.rateLimits !== null && nativeWindowKey(reading.rateLimits.windows) !== windowsBefore;
      if (dropped || windowsChanged) break;
    } catch {
      // A failed re-read is retried at the next delay.
    }
  }
  await deps.republish().catch(() => undefined);
}

async function redeemOnce(idempotencyKey: string): Promise<RedeemResult> {
  const identity = codexLoginIdentity(await deps.readToken());
  if (identity === null) throw new RedeemLoginError('Codex is not signed in with a ChatGPT account');
  const overlay = getCodexResetCreditsOverlayState();
  if (overlay === null || overlay.identity !== identity) {
    clearCodexResetCreditsOverlay();
    throw new RedeemLoginError('The Codex sign-in changed. Refresh before using a reset credit.');
  }
  const windowsBefore = publishedNativeWindows();
  let outcome: CodexRedeemOutcome;
  try {
    outcome = await deps.consume(idempotencyKey);
  } catch {
    throw new RedeemTransportError('Codex did not answer');
  }
  if (outcome === 'reset' || outcome === 'alreadyRedeemed') {
    await rereadAfterRedeem(identity, overlay.credits.availableCount, windowsBefore);
  }
  return result(outcome);
}

/** Redeem one Codex reset credit for `codex:native` (the operator's confirmed click). */
export async function redeemCodexResetCredit(idempotencyKey: string): Promise<RedeemResult> {
  if (deps.isFixtureMode()) return fixtureRedeem(idempotencyKey);
  const done = redeemDone.get(idempotencyKey);
  if (done && deps.now() - done.at < REDEEM_REMEMBER_MS) return done.result;
  const pending = redeemInFlight.get(idempotencyKey);
  if (pending) return pending;
  const run = redeemChain.then(() => redeemOnce(idempotencyKey));
  redeemChain = run.catch(() => undefined);
  redeemInFlight.set(idempotencyKey, run);
  try {
    const outcome = await run;
    redeemDone.set(idempotencyKey, { result: outcome, at: deps.now() });
    return outcome;
  } finally {
    redeemInFlight.delete(idempotencyKey);
  }
}

/** Test seam: forget all state and replace dependencies. */
export function resetPlanUsageResetCreditsForTests(overrides: Partial<PlanUsageResetCreditsDeps> = {}): void {
  deps = { ...defaultDeps, ...overrides };
  lastReadAt = Number.NEGATIVE_INFINITY;
  inFlight = null;
  setCodexResetCreditsOverlayState(null);
  redeemChain = Promise.resolve();
  redeemInFlight.clear();
  redeemDone.clear();
  fixtureKeys.clear();
}
