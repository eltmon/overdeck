/**
 * PAN-6058: the Codex reset-credits overlay's state, kept in a leaf module so
 * the plan-usage service can read it without importing
 * `plan-usage-reset-credits.ts` (which imports the service; a cycle otherwise).
 *
 * The overlay holds the banked Codex reset credits read through a short-lived
 * app-server, bound to the native login they were read for (`identity`:
 * `accountId ?? email`). Memory only.
 */
import type { PlanUsageResetCredits } from '@overdeck/contracts';

export interface CodexResetCreditsOverlay {
  identity: string;
  credits: PlanUsageResetCredits;
  readAt: number;
}

let overlay: CodexResetCreditsOverlay | null = null;

/** The stored overlay, with the login it belongs to. */
export function getCodexResetCreditsOverlayState(): CodexResetCreditsOverlay | null {
  return overlay;
}

export function setCodexResetCreditsOverlayState(next: CodexResetCreditsOverlay | null): void {
  overlay = next;
}

/** The stored credits for codex:native (the identity is checked on every refresh and before every redeem). */
export function getCodexResetCreditsOverlay(): PlanUsageResetCredits | null {
  return overlay?.credits ?? null;
}
