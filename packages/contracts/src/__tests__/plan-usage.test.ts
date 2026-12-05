import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { Schema } from "effect"

import { INITIAL_READ_MODEL_STATE, applyEvent, syncSnapshot } from "../event-reducers"
import { PlanUsageSnapshot } from "../plan-usage"
import { DomainEvent } from "../events"

// PAN-6054: the plan-usage snapshot is a plain-replace, emit-only read-model field.

function snapshot(weeklyUsed: number): PlanUsageSnapshot {
  return {
    generatedAt: "2026-12-05T03:00:00.000Z",
    refreshMinutes: 5,
    claudePolling: true,
    providers: [
      {
        id: "claude",
        name: "Claude",
        plan: "Max 20x",
        planLong: "Claude Max 20x",
        manageUsageUrl: "https://claude.ai/settings/usage",
        activeAccountKey: "claude:native",
        preferredAccountKey: null,
        accounts: [
          {
            key: "claude:native",
            provider: "claude",
            label: "Claude Code sign-in",
            email: "someone@example.com",
            isNative: true,
            plan: "Max 20x",
            status: "ok",
            error: null,
            stale: false,
            source: "oauth",
            checkedAt: "2026-12-05T02:59:30.000Z",
            lastGoodAt: "2026-12-05T02:59:30.000Z",
            windows: [
              {
                id: "weekly", kind: "weekly", label: "Weekly", shortLabel: "Wk",
                usedPercent: weeklyUsed, resetsAt: "2026-12-09T17:00:00.000Z",
                windowMinutes: 10080, modelScope: null, limitReached: false,
              },
              {
                id: "scoped:fable", kind: "scoped", label: "Weekly · Fable", shortLabel: "Fable",
                usedPercent: 0.8, resetsAt: "2026-12-09T17:00:00.000Z",
                windowMinutes: 10080, modelScope: "Fable", limitReached: false,
              },
            ],
            credits: {
              title: "Usage credits", enabled: false, currency: "USD", used: 0,
              limit: null, balance: null, unlimited: false, percent: null,
            },
            breakdown: [{ key: "claude_code", label: "Claude Code", percentOfLimit: 20 }],
            routingRank: null,
            resetCredits: {
              availableCount: 2, nextExpiresAt: "2026-12-07T03:00:00.000Z", redeemable: false,
              checkedAt: "2026-12-05T02:59:30.000Z",
              options: [{ kind: "full", label: "Full reset", availableCount: 2, expiresAt: "2026-12-07T03:00:00.000Z" }],
            },
            needsSignIn: false,
          },
        ],
      },
      {
        id: "codex",
        name: "Codex",
        plan: null,
        planLong: null,
        manageUsageUrl: "https://chatgpt.com/#settings/Usage",
        activeAccountKey: null,
        preferredAccountKey: null,
        accounts: [
          {
            key: "codex:native", provider: "codex", label: "Codex sign-in", email: null,
            isNative: true, plan: null, status: "not_configured", error: null, stale: false,
            source: null, checkedAt: null, lastGoodAt: null, windows: [], credits: null,
            breakdown: [], routingRank: null, resetCredits: null, needsSignIn: true,
          },
        ],
      },
    ],
  }
}

describe("plan_usage.changed (PAN-6054)", () => {
  it("replaces the read-model plan-usage snapshot and advances the sequence", () => {
    expect(INITIAL_READ_MODEL_STATE.planUsage).toBeNull()
    const first = applyEvent(INITIAL_READ_MODEL_STATE, {
      type: "plan_usage.changed", sequence: 3, timestamp: "t", payload: snapshot(20),
    })
    expect(first.planUsage).toEqual(snapshot(20))
    expect(first.sequence).toBe(3)
    const second = applyEvent(first, {
      type: "plan_usage.changed", sequence: 4, timestamp: "t", payload: snapshot(42),
    })
    expect(second.planUsage).toEqual(snapshot(42))
    expect(second.sequence).toBe(4)
  })

  it("keeps the prior plan usage when a snapshot arrives without one", () => {
    const withUsage = applyEvent(INITIAL_READ_MODEL_STATE, {
      type: "plan_usage.changed", sequence: 1, timestamp: "t", payload: snapshot(20),
    })
    const synced = syncSnapshot(withUsage, {
      sequence: 2, agents: [], specialists: [], timestamp: "t",
    } as never)
    expect(synced.planUsage).toEqual(snapshot(20))
  })

  it("takes the plan usage from a snapshot that carries one", () => {
    const synced = syncSnapshot(INITIAL_READ_MODEL_STATE, {
      sequence: 1, agents: [], specialists: [], planUsage: snapshot(10), timestamp: "t",
    } as never)
    expect(synced.planUsage).toEqual(snapshot(10))
  })

  it("decodes as a domain event", () => {
    const event = { type: "plan_usage.changed", sequence: 1, timestamp: "t", payload: snapshot(10) }
    expect(Schema.decodeUnknownSync(DomainEvent)(event)).toEqual(event)
  })

  it("decodes the full snapshot shape and rejects a window without usedPercent", () => {
    expect(Schema.decodeUnknownSync(PlanUsageSnapshot)(snapshot(20))).toEqual(snapshot(20))
    const broken = snapshot(20) as unknown as {
      providers: Array<{ accounts: Array<{ windows: Array<Record<string, unknown>> }> }>
    }
    delete broken.providers[0]!.accounts[0]!.windows[0]!["usedPercent"]
    expect(() => Schema.decodeUnknownSync(PlanUsageSnapshot)(broken)).toThrow()
  })

  // PAN-6058: reset credits, needsSignIn and the pinned account key.
  it("decodes an account with resetCredits and rejects one without needsSignIn", () => {
    const decoded = Schema.decodeUnknownSync(PlanUsageSnapshot)(snapshot(20))
    expect(decoded.providers[0]!.accounts[0]!.resetCredits?.availableCount).toBe(2)
    expect(decoded.providers[0]!.preferredAccountKey).toBeNull()
    const broken = snapshot(20) as unknown as { providers: Array<{ accounts: Array<Record<string, unknown>> }> }
    delete broken.providers[0]!.accounts[0]!["needsSignIn"]
    expect(() => Schema.decodeUnknownSync(PlanUsageSnapshot)(broken)).toThrow()
  })

  it("decodes the committed mixed.json fixture with two redeemable Codex resets", () => {
    const text = readFileSync(join(__dirname, "../../../../tests/fixtures/plan-usage/mixed.json"), "utf8")
    const decoded = Schema.decodeUnknownSync(PlanUsageSnapshot)(JSON.parse(text))
    const codexNative = decoded.providers.find((p) => p.id === "codex")!.accounts.find((a) => a.key === "codex:native")!
    expect(codexNative.resetCredits).toMatchObject({ availableCount: 2, redeemable: true })
  })
})
