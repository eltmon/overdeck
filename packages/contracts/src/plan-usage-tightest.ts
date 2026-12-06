import type { PlanUsageSnapshot, PlanUsageWindow } from "./plan-usage"

// ─── Tightest plan-usage limit (PAN-6058) ───────────────────────────────────
//
// One rule for "the limit closest to running out", shared by the phone view
// (`/m?tab=usage`), `GET /api/plan-usage/tightest` and the desktop tray. It
// looks only at each provider's active account, which is the login sessions
// actually spend.

export interface TightestLimit {
  providerId: string
  providerName: string
  accountKey: string
  windowId: string
  windowLabel: string
  usedPercent: number
  resetsAt: string | null
  limitReached: boolean
}

/** A window that hit its limit counts as 100 % used. */
function effectivePercent(window: PlanUsageWindow): number {
  return window.limitReached ? 100 : window.usedPercent
}

/** Earlier reset first; a missing or unparseable reset sorts last. */
function resetMs(resetsAt: string | null): number {
  if (resetsAt === null) return Number.POSITIVE_INFINITY
  const at = Date.parse(resetsAt)
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at
}

/** The fullest window of any provider's active account (scoped and monthly windows count). */
export function tightestLimit(snapshot: PlanUsageSnapshot | null): TightestLimit | null {
  if (snapshot === null) return null
  let best: TightestLimit | null = null
  let bestPercent = Number.NEGATIVE_INFINITY
  let bestReset = Number.POSITIVE_INFINITY
  for (const provider of snapshot.providers) {
    const account = provider.accounts.find((candidate) => candidate.key === provider.activeAccountKey)
    if (!account || account.status === "not_configured") continue
    for (const window of account.windows) {
      const percent = effectivePercent(window)
      const reset = resetMs(window.resetsAt)
      // Strictly better only: an equal window from an earlier provider keeps its place.
      if (percent < bestPercent || (percent === bestPercent && reset >= bestReset)) continue
      bestPercent = percent
      bestReset = reset
      best = {
        providerId: provider.id,
        providerName: provider.name,
        accountKey: account.key,
        windowId: window.id,
        windowLabel: window.label,
        usedPercent: percent,
        resetsAt: window.resetsAt,
        limitReached: window.limitReached,
      }
    }
  }
  return best
}
