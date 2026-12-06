import { describe, expect, it } from "vitest"
import { harnessHasUsageLimitReader, harnessSupportsScheduledMessages, usageLimitDetectionFor } from "../index"

// PAN-6034 WI-5: the reader map lives in contracts so Home can ask before a conversation exists.
describe("harness usage-limit readers", () => {
  it("schedules only for harnesses read by the Claude transcript reader", () => {
    expect(harnessSupportsScheduledMessages("claude-code")).toBe(true)
    expect(harnessSupportsScheduledMessages("codex")).toBe(false)
    expect(harnessSupportsScheduledMessages("pi")).toBe(false)
  })

  it("reports a reader for claude-code and codex, none for pi", () => {
    expect(harnessHasUsageLimitReader("claude-code")).toBe(true)
    expect(harnessHasUsageLimitReader("codex")).toBe(true)
    expect(harnessHasUsageLimitReader("pi")).toBe(false)
    expect(usageLimitDetectionFor("kimi-code")).toBe("kimi-pane")
  })
})
