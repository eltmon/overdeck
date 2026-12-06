import { describe, expect, it } from "vitest"

import { isPaneStateLive, presenceForPaneState } from "../backend-pane"

describe("presenceForPaneState", () => {
  it("maps idle to idle", () => {
    expect(presenceForPaneState("idle")).toBe("idle")
  })

  it("maps working to active", () => {
    expect(presenceForPaneState("working")).toBe("active")
  })

  it("maps blocked to active", () => {
    expect(presenceForPaneState("blocked")).toBe("active")
  })

  it("maps done to idle, not ended", () => {
    expect(presenceForPaneState("done")).toBe("idle")
  })

  it("maps exited to ended", () => {
    expect(presenceForPaneState("exited")).toBe("ended")
  })

  it("maps unknown to idle", () => {
    expect(presenceForPaneState("unknown")).toBe("idle")
  })
})

describe("isPaneStateLive (PAN-5013)", () => {
  it("reads a done pane as live: a finished turn at the prompt", () => {
    expect(isPaneStateLive("done")).toBe(true)
  })

  it("reads working, blocked, idle and unknown panes as live", () => {
    for (const state of ["working", "blocked", "idle", "unknown"] as const) {
      expect(isPaneStateLive(state)).toBe(true)
    }
  })

  it("reads only an exited pane as not live", () => {
    expect(isPaneStateLive("exited")).toBe(false)
  })
})
