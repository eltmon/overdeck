import { describe, expect, it } from "vitest"

import { PLAN_CAPACITY, capacityWeight } from "../plan-capacity"

// PAN-6056 WI-17: the capacity weights pooled Limits bars use.

describe("capacityWeight", () => {
  it("weights a known plan by window kind", () => {
    expect(capacityWeight("claude", "Max 20x", "session")).toBe(20)
    expect(capacityWeight("claude", "Max 5x", "weekly")).toBe(5)
    expect(capacityWeight("codex", "Pro 100", "session")).toBe(5)
  })

  it("weighs an unknown plan, a missing plan or another kind as 1", () => {
    expect(capacityWeight("claude", null, "session")).toBe(1)
    expect(capacityWeight("codex", "Pro 500", "session")).toBe(1)
    expect(capacityWeight("claude", "Max 20x", "scoped")).toBe(1)
  })
})

describe("PLAN_CAPACITY", () => {
  it("gives every entry a source URL and a source", () => {
    for (const entry of PLAN_CAPACITY) {
      expect(entry.sourceUrl, entry.plan).toMatch(/^https:\/\//)
      expect(["published", "inferred"]).toContain(entry.source)
    }
  })
})
