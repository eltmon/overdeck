import { describe, expect, it } from "vitest"
import {
  exhaustedResetAt,
  isWindowExhausted,
  modelExhaustion,
  nearLimitWindows,
  planUsageProviderForModel,
  planUsageResetBucket,
  type PlanUsageAccount,
  type PlanUsageProvider,
  type PlanUsageSnapshot,
  type PlanUsageWindow,
} from "../index"

// PAN-6057 WI-2: shared plan-usage limit helpers.

const NOW = Date.parse("2026-12-05T12:00:00.000Z")
const IN_2H = "2026-12-05T14:00:00.000Z"
const IN_3D = "2026-12-08T18:59:59.786Z"
const IN_40D = "2027-01-14T12:00:00.000Z"
const PAST = "2026-12-05T11:00:00.000Z"

function win(overrides: Partial<PlanUsageWindow> & { id: string }): PlanUsageWindow {
  return {
    kind: "weekly",
    label: "Weekly",
    shortLabel: "Wk",
    usedPercent: 10,
    resetsAt: IN_3D,
    windowMinutes: 10080,
    modelScope: null,
    limitReached: false,
    ...overrides,
  }
}

function account(key: string, provider: string, windows: PlanUsageWindow[]): PlanUsageAccount {
  return {
    key,
    provider,
    label: key,
    email: null,
    isNative: !key.includes(":pool:"),
    plan: "Max",
    status: "ok",
    error: null,
    stale: false,
    source: "oauth",
    checkedAt: null,
    lastGoodAt: null,
    windows,
    credits: null,
    breakdown: [],
    routingRank: null,
    resetCredits: null,
    needsSignIn: false,
  }
}

function provider(id: "claude" | "codex", accounts: PlanUsageAccount[], activeAccountKey: string | null): PlanUsageProvider {
  return {
    id,
    name: id === "claude" ? "Claude" : "Codex",
    plan: "Max",
    planLong: null,
    manageUsageUrl: null,
    activeAccountKey,
    preferredAccountKey: null,
    accounts,
  }
}

function snapshot(providers: PlanUsageProvider[]): PlanUsageSnapshot {
  return { generatedAt: new Date(NOW).toISOString(), refreshMinutes: 5, claudePolling: true, providers }
}

function claudeSnapshot(windows: PlanUsageWindow[], poolWindows: PlanUsageWindow[] = []): PlanUsageSnapshot {
  return snapshot([
    provider(
      "claude",
      [account("claude:native", "claude", windows), account("claude:pool:work", "claude", poolWindows)],
      "claude:native",
    ),
  ])
}

describe("planUsageProviderForModel (contracts-limits.ac1)", () => {
  it("maps the codex harness and GPT models to codex", () => {
    expect(planUsageProviderForModel(null, "codex")).toBe("codex")
    expect(planUsageProviderForModel("anything", "codex")).toBe("codex")
    expect(planUsageProviderForModel("gpt-5.6", null)).toBe("codex")
    expect(planUsageProviderForModel("gpt-5.6", "claude-code")).toBe("codex")
    expect(planUsageProviderForModel("o3", "pi")).toBe("codex")
  })

  it("maps Claude models on Claude Code (or no harness) to claude", () => {
    expect(planUsageProviderForModel("claude-opus-5-5", "claude-code")).toBe("claude")
    expect(planUsageProviderForModel("sonnet", null)).toBe("claude")
  })

  it("returns null for models with no plan-usage data", () => {
    expect(planUsageProviderForModel("k3", "claude-code")).toBeNull()
    expect(planUsageProviderForModel("claude-opus-5-5", "opencode")).toBeNull()
    expect(planUsageProviderForModel(null, null)).toBeNull()
  })
})

describe("isWindowExhausted", () => {
  it("needs the limit flag or ≥ 99.5 % used, and a future reset", () => {
    expect(isWindowExhausted(win({ id: "weekly", limitReached: true }), NOW)).toBe(true)
    expect(isWindowExhausted(win({ id: "weekly", usedPercent: 99.5 }), NOW)).toBe(true)
    expect(isWindowExhausted(win({ id: "weekly", usedPercent: 99.4 }), NOW)).toBe(false)
    expect(isWindowExhausted(win({ id: "weekly", limitReached: true, resetsAt: PAST }), NOW)).toBe(false)
    expect(isWindowExhausted(win({ id: "weekly", limitReached: true, resetsAt: null }), NOW)).toBe(false)
  })
})

describe("exhaustedResetAt (contracts-limits.ac2, ac3)", () => {
  it("returns the reset of an exhausted weekly window", () => {
    const snap = claudeSnapshot([win({ id: "weekly", limitReached: true, resetsAt: IN_3D })])
    expect(exhaustedResetAt(snap, "claude", NOW)).toBe(IN_3D)
  })

  it("returns the latest reset when several windows are exhausted", () => {
    const snap = claudeSnapshot([
      win({ id: "session", kind: "session", label: "5-hour", usedPercent: 100, resetsAt: IN_2H }),
      win({ id: "weekly", limitReached: true, resetsAt: IN_3D }),
    ])
    expect(exhaustedResetAt(snap, "claude", NOW)).toBe(IN_3D)
  })

  it("counts a scoped Fable window only for a model whose id contains fable", () => {
    const snap = claudeSnapshot([
      win({ id: "scoped:fable", kind: "scoped", label: "Weekly · Fable", modelScope: "Fable", limitReached: true }),
    ])
    expect(exhaustedResetAt(snap, "claude", NOW)).toBeNull()
    expect(exhaustedResetAt(snap, "claude", NOW, "claude-opus-5-5")).toBeNull()
    expect(exhaustedResetAt(snap, "claude", NOW, "claude-fable-5-2")).toBe(IN_3D)
  })

  it("returns null when the only exhausted window resets more than 31 days ahead", () => {
    const snap = claudeSnapshot([win({ id: "monthly", kind: "monthly", limitReached: true, resetsAt: IN_40D })])
    expect(exhaustedResetAt(snap, "claude", NOW)).toBeNull()
  })

  it("ignores pool accounts and missing snapshots", () => {
    const snap = claudeSnapshot([win({ id: "weekly" })], [win({ id: "weekly", limitReached: true })])
    expect(exhaustedResetAt(snap, "claude", NOW)).toBeNull()
    expect(exhaustedResetAt(null, "claude", NOW)).toBeNull()
  })
})

describe("modelExhaustion", () => {
  it("reports the provider, reset and window label of an exhausted model", () => {
    const snap = claudeSnapshot([win({ id: "weekly", limitReached: true })])
    expect(modelExhaustion(snap, "claude-opus-5-5", "claude-code", NOW)).toEqual({
      provider: "claude",
      resetsAt: IN_3D,
      windowLabel: "Weekly",
    })
  })

  it("returns null for a model with headroom or without a provider", () => {
    const snap = claudeSnapshot([win({ id: "weekly", usedPercent: 50 })])
    expect(modelExhaustion(snap, "claude-opus-5-5", "claude-code", NOW)).toBeNull()
    expect(modelExhaustion(snap, "k3", "claude-code", NOW)).toBeNull()
  })

  it("keeps the exhaustion but drops a reset more than 31 days ahead", () => {
    const snap = claudeSnapshot([win({ id: "monthly", kind: "monthly", label: "Monthly", limitReached: true, resetsAt: IN_40D })])
    expect(modelExhaustion(snap, "claude-opus-5-5", null, NOW)).toEqual({ provider: "claude", resetsAt: null, windowLabel: "Monthly" })
  })
})

describe("nearLimitWindows (contracts-limits.ac4)", () => {
  it("returns one entry per active-account window at or above the threshold and none for pool accounts", () => {
    const snap = snapshot([
      provider(
        "claude",
        [
          account("claude:native", "claude", [
            win({ id: "session", kind: "session", label: "5-hour", usedPercent: 80, resetsAt: IN_2H }),
            win({ id: "weekly", usedPercent: 84 }),
            win({ id: "scoped:fable", kind: "scoped", usedPercent: 79.9 }),
          ]),
          account("claude:pool:work", "claude", [win({ id: "weekly", usedPercent: 99 })]),
        ],
        "claude:native",
      ),
      provider("codex", [account("codex:native", "codex", [win({ id: "weekly", usedPercent: 12 })])], "codex:native"),
    ])
    const near = nearLimitWindows(snap, 80)
    expect(near.map((entry) => `${entry.accountKey}/${entry.window.id}`)).toEqual(["claude:native/session", "claude:native/weekly"])
    expect(near[1]).toMatchObject({
      provider: "claude",
      key: "claude:native:weekly:2026-12-08T19:00:00.000Z",
      id: "plan-usage-near:claude:native:weekly:2026-12-08T19:00:00.000Z",
    })
  })

  it("returns nothing without a snapshot", () => {
    expect(nearLimitWindows(null, 80)).toEqual([])
  })
})

describe("planUsageResetBucket", () => {
  it("rounds to the nearest 10 minutes so second-level drift keeps one bucket", () => {
    expect(planUsageResetBucket("2026-12-08T18:59:59.786Z")).toBe("2026-12-08T19:00:00.000Z")
    expect(planUsageResetBucket("2026-12-08T19:00:01.120Z")).toBe("2026-12-08T19:00:00.000Z")
    expect(planUsageResetBucket(null)).toBe("none")
    expect(planUsageResetBucket("garbage")).toBe("none")
  })
})
