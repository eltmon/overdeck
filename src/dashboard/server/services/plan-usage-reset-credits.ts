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
 * credits are an extra and never surface an error. Nothing here rejects.
 */
import { readCodexAccountRateLimits, type CodexAccountReading } from '../../../lib/plan-usage/codex-account-rpc.js';
import { readNativeCodexToken, type NativeCodexToken } from '../../../lib/plan-usage/codex.js';
import { writeLiveDrop } from '../../../lib/plan-usage/live-drop.js';
import { isPlanUsageFixtureMode, refreshPlanUsage } from './plan-usage-service.js';
import {
  getCodexResetCreditsOverlayState,
  setCodexResetCreditsOverlayState,
} from './plan-usage-reset-credits-state.js';

export { getCodexResetCreditsOverlay } from './plan-usage-reset-credits-state.js';

/** The refresh route's trigger keeps credits at most this old while someone looks. */
export const CODEX_RESET_CREDITS_MAX_AGE_MS = 5 * 60_000;
export const CODEX_RESET_CREDIT_DROP = 'codex-reset-credit.json';

export interface PlanUsageResetCreditsDeps {
  readToken: () => Promise<NativeCodexToken | null>;
  readAccount: () => Promise<CodexAccountReading>;
  writeDrop: (fileName: string, payload: unknown) => Promise<void>;
  republish: () => Promise<unknown>;
  isFixtureMode: () => boolean;
  now: () => number;
}

const defaultDeps: PlanUsageResetCreditsDeps = {
  readToken: readNativeCodexToken,
  readAccount: () => readCodexAccountRateLimits(),
  writeDrop: (fileName, payload) => writeLiveDrop(fileName, payload),
  republish: () => refreshPlanUsage({ manual: false }),
  isFixtureMode: isPlanUsageFixtureMode,
  now: Date.now,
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

/** Test seam: forget all state and replace dependencies. */
export function resetPlanUsageResetCreditsForTests(overrides: Partial<PlanUsageResetCreditsDeps> = {}): void {
  deps = { ...defaultDeps, ...overrides };
  lastReadAt = Number.NEGATIVE_INFINITY;
  inFlight = null;
  setCodexResetCreditsOverlayState(null);
}
