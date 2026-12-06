import { describe, expect, it } from "vitest"

import type { PlanUsageAccount, PlanUsageProvider, PlanUsageSnapshot, PlanUsageWindow } from "../plan-usage"
import { tightestLimit } from "../plan-usage-tightest"

// PAN-6058: one tightest-limit rule for /m, /api/plan-usage/tightest and the tray.

function win(id: string, usedPercent: number, resetsAt: string | null, extra: Partial<PlanUsageWindow> = {}): PlanUsageWindow {
  const kind = id === "session" ? "session" : id === "weekly" ? "weekly" : id.startsWith("scoped:") ? "scoped" : "monthly"
  return {
    id, kind, label: id === "session" ? "5-hour" : id === "weekly" ? "Weekly" : `Weekly · ${id}`, shortLabel: id,
    usedPercent, resetsAt, windowMinutes: null, modelScope: null, limitReached: false, ...extra,
  }
}

function account(key: string, windows: PlanUsageWindow[], over: Partial<PlanUsageAccount> = {}): PlanUsageAccount {
  return {
    key, provider: key.split(":")[0]!, label: key, email: null, isNative: !key.includes(":pool:"), plan: null,
    status: "ok", error: null, stale: false, source: "oauth", checkedAt: null, lastGoodAt: null,
    windows, credits: null, breakdown: [], routingRank: null, resetCredits: null, needsSignIn: false, ...over,
  }
}

function provider(id: string, active: string | null, accounts: PlanUsageAccount[]): PlanUsageProvider {
  return {
    id, name: id === "claude" ? "Claude" : "Codex", plan: null, planLong: null, manageUsageUrl: null,
    activeAccountKey: active, preferredAccountKey: null, accounts,
  }
}

function snapshot(providers: PlanUsageProvider[]): PlanUsageSnapshot {
  return { generatedAt: "2026-12-05T12:00:00.000Z", refreshMinutes: 5, claudePolling: true, providers }
}

const SOON = "2026-12-05T14:00:00.000Z"
const LATER = "2026-12-08T14:00:00.000Z"

describe("tightestLimit", () => {
  it("returns null for a null snapshot and when every provider is unconfigured", () => {
    expect(tightestLimit(null)).toBeNull()
    const unconfigured = snapshot([
      provider("claude", "claude:native", [account("claude:native", [win("weekly", 50, LATER)], { status: "not_configured" })]),
      provider("codex", null, [account("codex:native", [], { status: "not_configured" })]),
    ])
    expect(tightestLimit(unconfigured)).toBeNull()
  })

  it("picks a scoped window over the weekly one when it is fuller", () => {
    const result = tightestLimit(snapshot([
      provider("claude", "claude:native", [account("claude:native", [
        win("session", 20, SOON), win("weekly", 40, LATER), win("scoped:fable", 72, LATER),
      ])]),
    ]))
    expect(result).toMatchObject({ providerId: "claude", windowId: "scoped:fable", windowLabel: "Weekly · scoped:fable", usedPercent: 72 })
  })

  it("counts a window that reached its limit as 100 %", () => {
    const result = tightestLimit(snapshot([
      provider("claude", "claude:native", [account("claude:native", [win("weekly", 90, LATER)])]),
      provider("codex", "codex:native", [account("codex:native", [win("session", 40, SOON, { limitReached: true })])]),
    ]))
    expect(result).toMatchObject({ providerId: "codex", windowId: "session", usedPercent: 100, limitReached: true })
  })

  it("breaks a tie by the earlier reset, then by provider order", () => {
    const byReset = tightestLimit(snapshot([
      provider("claude", "claude:native", [account("claude:native", [win("weekly", 60, LATER)])]),
      provider("codex", "codex:native", [account("codex:native", [win("session", 60, SOON)])]),
    ]))
    expect(byReset).toMatchObject({ providerId: "codex", resetsAt: SOON })

    const byProvider = tightestLimit(snapshot([
      provider("claude", "claude:native", [account("claude:native", [win("weekly", 60, SOON)])]),
      provider("codex", "codex:native", [account("codex:native", [win("weekly", 60, SOON)])]),
    ]))
    expect(byProvider).toMatchObject({ providerId: "claude" })

    const nullLast = tightestLimit(snapshot([
      provider("claude", "claude:native", [account("claude:native", [win("weekly", 60, null)])]),
      provider("codex", "codex:native", [account("codex:native", [win("weekly", 60, LATER)])]),
    ]))
    expect(nullLast).toMatchObject({ providerId: "codex" })
  })

  it("ignores a non-active pool account, however full", () => {
    const result = tightestLimit(snapshot([
      provider("codex", "codex:native", [
        account("codex:native", [win("weekly", 30, LATER)]),
        account("codex:pool:work.json", [win("weekly", 99, SOON)]),
      ]),
    ]))
    expect(result).toMatchObject({ accountKey: "codex:native", usedPercent: 30 })
  })
})
