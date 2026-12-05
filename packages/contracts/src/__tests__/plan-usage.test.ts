import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
  HttpQuotaResponse,
  PlanUsageAccount,
  PlanUsageAccountStatus,
  PlanUsageSnapshot,
  PlanUsageSource,
} from "../plan-usage"

const fixture = (name: string) =>
  fileURLToPath(new URL(`../../../../tests/fixtures/plan-usage/${name}`, import.meta.url))

const account = {
  key: "deepseek:api",
  provider: "deepseek",
  label: "DeepSeek API key",
  email: null,
  isNative: true,
  plan: null,
  status: "ok",
  error: null,
  stale: false,
  source: "api",
  checkedAt: "2026-12-05T10:00:00.000Z",
  lastGoodAt: "2026-12-05T10:00:00.000Z",
  windows: [
    {
      id: "pool:gemini",
      kind: "pool",
      label: "Gemini",
      shortLabel: "Gem",
      usedPercent: 40,
      resetsAt: null,
      windowMinutes: null,
      modelScope: null,
      limitReached: false,
      group: "Gemini",
      preferred: true,
    },
  ],
  credits: null,
  breakdown: [],
  routingRank: null,
  balances: [{ currency: "CNY", total: 110, granted: 10, toppedUp: 100 }],
  resetCredits: null,
  needsSignIn: false,
}

describe("plan-usage contract (PAN-6055)", () => {
  it("decodes the S2 UAT fixtures: every provider, plus one HTTP source", async () => {
    const all = Schema.decodeUnknownSync(PlanUsageSnapshot)(JSON.parse(await readFile(fixture("all-providers.json"), "utf8")))
    expect(all.providers.map((provider) => provider.id)).toEqual([
      "claude", "codex", "kimi", "grok", "zai", "opencode-go", "cursor", "copilot",
      "minimax", "deepseek", "antigravity", "muse", "http:0a1b2c3d",
    ])
    const status = (id: string) => all.providers.find((provider) => provider.id === id)!.accounts[0]!.status
    expect([status("copilot"), status("zai"), status("antigravity"), status("muse"), status("minimax")]).toEqual([
      "needs_consent", "unavailable", "unavailable", "unavailable", "not_configured",
    ])
    const empty = Schema.decodeUnknownSync(PlanUsageSnapshot)(JSON.parse(await readFile(fixture("empty.json"), "utf8")))
    expect(empty.providers).toHaveLength(12)
    expect(empty.providers.every((provider) => provider.accounts.every((account) => account.status === "not_configured"))).toBe(true)
  })

  it("still decodes the S1 fixtures", async () => {
    for (const name of ["mixed.json", "exhausted.json"]) {
      const raw: unknown = JSON.parse(await readFile(fixture(name), "utf8"))
      expect(() => Schema.decodeUnknownSync(PlanUsageSnapshot)(raw)).not.toThrow()
    }
  })

  it("keeps balances, window group and preferred", () => {
    const decoded = Schema.decodeUnknownSync(PlanUsageAccount)(account)
    expect(decoded.balances).toEqual([{ currency: "CNY", total: 110, granted: 10, toppedUp: 100 }])
    expect(decoded.windows[0]?.group).toBe("Gemini")
    expect(decoded.windows[0]?.preferred).toBe(true)
  })

  it("accepts the new status and source literals", () => {
    expect(Schema.decodeUnknownSync(PlanUsageAccountStatus)("needs_consent")).toBe("needs_consent")
    for (const source of ["api", "cli", "hub", "http"]) {
      expect(Schema.decodeUnknownSync(PlanUsageSource)(source)).toBe(source)
    }
  })

  // PAN-6058: reset credits, needsSignIn and the pinned account key.
  it("decodes an account with resetCredits and rejects one without needsSignIn", () => {
    const withCredits = {
      ...account,
      resetCredits: {
        availableCount: 2, nextExpiresAt: "2026-12-07T03:00:00.000Z", redeemable: false, checkedAt: "2026-12-05T10:00:00.000Z",
        options: [{ kind: "full", label: "Full reset", availableCount: 2, expiresAt: "2026-12-07T03:00:00.000Z" }],
      },
    }
    expect(Schema.decodeUnknownSync(PlanUsageAccount)(withCredits).resetCredits?.availableCount).toBe(2)
    const { needsSignIn: _omit, ...noSignIn } = account
    expect(() => Schema.decodeUnknownSync(PlanUsageAccount)(noSignIn)).toThrow()
  })

  it("decodes the committed mixed.json fixture with two redeemable Codex resets", async () => {
    const decoded = Schema.decodeUnknownSync(PlanUsageSnapshot)(JSON.parse(await readFile(fixture("mixed.json"), "utf8")))
    const codex = decoded.providers.find((p) => p.id === "codex")!
    expect(codex.preferredAccountKey).toBeNull()
    expect(codex.accounts.find((a) => a.key === "codex:native")!.resetCredits).toMatchObject({ availableCount: 2, redeemable: true })
  })

  describe("HttpQuotaResponse", () => {
    const window = { id: "session", kind: "session", label: "5-hour", usedPercent: 12.5 }
    const body = { version: 1, accounts: [{ id: "a", label: "A", windows: [window] }] }

    it("decodes a version 1 body", () => {
      const decoded = Schema.decodeUnknownSync(HttpQuotaResponse)(body)
      expect(decoded.accounts[0]?.windows[0]?.usedPercent).toBe(12.5)
    })

    it("rejects version 2", () => {
      expect(() => Schema.decodeUnknownSync(HttpQuotaResponse)({ ...body, version: 2 })).toThrow()
    })

    it("rejects a window without usedPercent", () => {
      const { usedPercent: _omit, ...noPercent } = window
      const bad = { version: 1, accounts: [{ id: "a", label: "A", windows: [noPercent] }] }
      expect(() => Schema.decodeUnknownSync(HttpQuotaResponse)(bad)).toThrow()
    })
  })
})
