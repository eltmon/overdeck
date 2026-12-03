import { describe, expect, it } from "vitest"
import type { UsageLimitHoldEntry, UsageLimitHoldSnapshot } from "../index"

// The contract has no runtime code; these tests are compile-time checks that
// `npm run typecheck:contracts` enforces (PAN-5856 WI-2).
describe("usage-limit hold contract", () => {
  const entry: UsageLimitHoldEntry = {
    id: "agent-pan-5836",
    kind: "agent",
    session: "agent-pan-5836",
    label: "PAN-5836 plan",
    issueId: "PAN-5836",
    role: "plan",
    resumeMode: "auto",
    window: "weekly",
    headline: "You've hit your weekly limit · resets Dec 6, 8pm (America/New_York)",
    resetsAt: null,
    resetsAtText: "Dec 6, 8pm (America/New_York)",
    resetSource: null,
    since: "2026-12-02T21:00:00.000Z",
    state: "answering",
  }

  it("accepts an auto, answering entry with an unknown reset time", () => {
    const snapshot: UsageLimitHoldSnapshot = { entries: [entry], run: null, autoResumeEnabled: true }
    expect(snapshot.entries[0]?.resumeMode).toBe("auto")
  })

  it("rejects an unknown resume mode at compile time", () => {
    const bad: UsageLimitHoldEntry = {
      ...entry,
      // @ts-expect-error 'manual' is not a UsageLimitHoldResumeMode
      resumeMode: "manual",
    }
    expect(bad.resumeMode).toBe("manual")
  })
})
