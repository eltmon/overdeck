// ─── Plan-usage limits (PAN-6057) ────────────────────────────────────────────
//
// Pure helpers over the plan-usage snapshot that both the server (usage-limit
// hold, near-limit alerts, pre-flight headroom) and the frontend (fallback
// model, Needs-you rows, limit card) share. "Exhausted" and "near limit" mean
// one thing everywhere because they are decided here.
//
// Only the provider's active account counts: pool accounts are CLIProxy
// alternates, and alerting on each of them would repeat one warning per login.

import type { PlanUsageAccount, PlanUsageProvider, PlanUsageSnapshot, PlanUsageWindow } from "./plan-usage"

/** The plan-usage provider ids S1 collects (Kimi, OpenCode, Grok arrive with S2). */
export type PlanUsageProviderId = "claude" | "codex"

/** A window at or above this used % counts as exhausted even before the provider says so. */
export const PLAN_USAGE_EXHAUSTED_PERCENT = 99.5

/** A reset time further ahead than this is treated as unknown (FR-2). */
export const PLAN_USAGE_MAX_RESET_AHEAD_MS = 31 * 24 * 60 * 60 * 1000

const CODEX_MODEL = /^(gpt-|o\d|codex)/i
const CLAUDE_MODEL = /claude|opus|sonnet|haiku|fable/i
const RESET_BUCKET_MS = 10 * 60 * 1000

/**
 * The plan a session bills against. The Codex harness always bills the
 * ChatGPT plan; a GPT model on another harness goes through CLIProxy, which
 * also bills it. A Claude model bills the Anthropic plan only on Claude Code
 * (or when the harness is unknown). Anything else has no plan-usage data.
 */
export function planUsageProviderForModel(model: string | null, harness: string | null): PlanUsageProviderId | null {
  if (harness === "codex") return "codex"
  if (model && CODEX_MODEL.test(model)) return "codex"
  if ((harness === null || harness === "claude-code") && model && CLAUDE_MODEL.test(model)) return "claude"
  return null
}

function resetMs(window: PlanUsageWindow): number | null {
  if (window.resetsAt === null) return null
  const at = Date.parse(window.resetsAt)
  return Number.isNaN(at) ? null : at
}

/** Used up (by the provider's flag or ≥ 99.5 %) with a reset still ahead. */
export function isWindowExhausted(window: PlanUsageWindow, nowMs: number): boolean {
  const at = resetMs(window)
  if (at === null || at <= nowMs) return false
  return window.limitReached || window.usedPercent >= PLAN_USAGE_EXHAUSTED_PERCENT
}

/** The provider entry and its active account, or nulls. */
export function activePlanUsageAccount(
  snapshot: PlanUsageSnapshot | null,
  provider: PlanUsageProviderId,
): { provider: PlanUsageProvider | null; account: PlanUsageAccount | null } {
  const entry = snapshot?.providers.find((candidate) => candidate.id === provider) ?? null
  const account = entry?.accounts.find((candidate) => candidate.key === entry.activeAccountKey) ?? null
  return { provider: entry, account }
}

/**
 * A scoped window ("Weekly · Fable") limits only its model: it applies when
 * its `modelScope` is a case-insensitive substring of the model id (D-12).
 * Without a model, scoped windows never apply.
 */
function windowAppliesToModel(window: PlanUsageWindow, model: string | null | undefined): boolean {
  if (window.kind !== "scoped") return true
  if (!model || !window.modelScope) return false
  return model.toLowerCase().includes(window.modelScope.toLowerCase())
}

function exhaustedWindows(
  snapshot: PlanUsageSnapshot | null,
  provider: PlanUsageProviderId,
  nowMs: number,
  model: string | null | undefined,
): PlanUsageWindow[] {
  const { account } = activePlanUsageAccount(snapshot, provider)
  if (!account) return []
  return account.windows.filter((window) => isWindowExhausted(window, nowMs) && windowAppliesToModel(window, model))
}

function latestWindow(windows: readonly PlanUsageWindow[]): PlanUsageWindow | null {
  return windows.reduce<PlanUsageWindow | null>(
    (best, window) => (best === null || (resetMs(window) ?? 0) > (resetMs(best) ?? 0) ? window : best),
    null,
  )
}

function boundedReset(window: PlanUsageWindow | null, nowMs: number): string | null {
  if (!window) return null
  const at = resetMs(window)
  if (at === null || at - nowMs > PLAN_USAGE_MAX_RESET_AHEAD_MS) return null
  return window.resetsAt
}

/**
 * The time the provider's active account can be used again: the latest reset
 * among its exhausted windows (scoped ones only when they match `model`).
 * Null when nothing is exhausted or that reset is more than 31 days ahead.
 */
export function exhaustedResetAt(
  snapshot: PlanUsageSnapshot | null,
  provider: PlanUsageProviderId,
  nowMs: number,
  model?: string | null,
): string | null {
  return boundedReset(latestWindow(exhaustedWindows(snapshot, provider, nowMs, model)), nowMs)
}

export interface PlanUsageModelExhaustion {
  readonly provider: PlanUsageProviderId
  /** Null when the reset is unknown or more than 31 days ahead. */
  readonly resetsAt: string | null
  /** The exhausted window's label: "5-hour", "Weekly", "Weekly · Fable". */
  readonly windowLabel: string
}

/** Whether `model` on `harness` cannot run now because its plan window is used up (D-12). */
export function modelExhaustion(
  snapshot: PlanUsageSnapshot | null,
  model: string | null,
  harness: string | null,
  nowMs: number,
): PlanUsageModelExhaustion | null {
  const provider = planUsageProviderForModel(model, harness)
  if (!provider) return null
  const window = latestWindow(exhaustedWindows(snapshot, provider, nowMs, model))
  if (!window) return null
  return { provider, resetsAt: boundedReset(window, nowMs), windowLabel: window.label }
}

/**
 * `resetsAt` rounded to the nearest 10 minutes, or "none". Rounding (not
 * flooring) keeps one bucket per reset: providers report resets such as
 * `…T18:59:59.786Z` that drift by a second between readings.
 */
export function planUsageResetBucket(resetsAt: string | null): string {
  if (resetsAt === null) return "none"
  const at = Date.parse(resetsAt)
  if (Number.isNaN(at)) return "none"
  return new Date(Math.round(at / RESET_BUCKET_MS) * RESET_BUCKET_MS).toISOString()
}

export interface PlanUsageNearLimitWindow {
  readonly provider: PlanUsageProviderId
  readonly accountKey: string
  readonly window: PlanUsageWindow
  /** `<accountKey>:<windowId>:<resetBucket>`: one per window per reset (D-9). */
  readonly key: string
  /** `plan-usage-near:<key>`: the near-limit activity id and the Needs-you row id. */
  readonly id: string
}

/** The active accounts' windows at or above `warnPercent` used (or flagged used up by the provider). */
export function nearLimitWindows(snapshot: PlanUsageSnapshot | null, warnPercent: number): PlanUsageNearLimitWindow[] {
  const result: PlanUsageNearLimitWindow[] = []
  for (const provider of ["claude", "codex"] as const) {
    const { account } = activePlanUsageAccount(snapshot, provider)
    if (!account) continue
    for (const window of account.windows) {
      if (window.usedPercent < warnPercent && !window.limitReached) continue
      const key = `${account.key}:${window.id}:${planUsageResetBucket(window.resetsAt)}`
      result.push({ provider, accountKey: account.key, window, key, id: `plan-usage-near:${key}` })
    }
  }
  return result
}
