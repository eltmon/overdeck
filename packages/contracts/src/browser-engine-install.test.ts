import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { BROWSER_ENGINE_FAILURE_REASONS, BrowserHostStatus } from "./browser"

const decodeStatus = Schema.decodeUnknownSync(BrowserHostStatus)

const baseStatus = {
  serverEpoch: "epoch-1",
  warnings: [],
  tabs: { total: 0, live: 0, maxTabs: 8 },
  memorySaver: { enabled: true, idleHours: 4 },
}

const installingEngine = {
  ok: false,
  reason: "engine_installing",
  message: "Overdeck is installing its browser engine (Chromium). The tab opens when it finishes.",
  fixCommand: null,
}

describe("BrowserHostStatus install state (PAN-6336)", () => {
  it("decodes an engine failure with reason engine_installing", () => {
    const decoded = decodeStatus({ ...baseStatus, engine: installingEngine })
    expect(decoded.engine).toEqual(installingEngine)
  })

  it("decodes a Running install and keeps it unchanged", () => {
    const install = { _tag: "Running", trigger: "first-use", startedAt: "2026-12-08T10:00:00.000Z", progress: 30 }
    const decoded = decodeStatus({ ...baseStatus, engine: installingEngine, install })
    expect(decoded.install).toEqual(install)
  })

  it("decodes a status without install", () => {
    const decoded = decodeStatus({ ...baseStatus, engine: installingEngine })
    expect(decoded.install).toBeUndefined()
  })

  it("decodes every install variant", () => {
    const variants = [
      { _tag: "Idle" },
      { _tag: "Running", trigger: "button", startedAt: "2026-12-08T10:00:00.000Z", progress: null },
      {
        _tag: "Succeeded",
        trigger: "boot",
        startedAt: "2026-12-08T10:00:00.000Z",
        finishedAt: "2026-12-08T10:02:00.000Z",
        followUp: null,
      },
      {
        _tag: "Failed",
        trigger: "first-use",
        startedAt: "2026-12-08T10:00:00.000Z",
        finishedAt: "2026-12-08T10:02:00.000Z",
        message: "download failed",
      },
    ]
    for (const install of variants) {
      expect(decodeStatus({ ...baseStatus, engine: installingEngine, install }).install, install._tag).toEqual(install)
    }
  })

  it("rejects a negative progress", () => {
    const install = { _tag: "Running", trigger: "first-use", startedAt: "2026-12-08T10:00:00.000Z", progress: -1 }
    expect(() => decodeStatus({ ...baseStatus, engine: installingEngine, install })).toThrow()
  })

  it("keeps every existing failure reason in place and appends engine_installing last", () => {
    expect(BROWSER_ENGINE_FAILURE_REASONS).toEqual([
      "driver_missing",
      "engine_not_installed",
      "executable_not_found",
      "unsupported_platform",
      "sandbox_blocked",
      "missing_libraries",
      "running_as_root",
      "profile_in_use",
      "resource_pressure",
      "launch_failed",
      "engine_installing",
    ])
  })
})
