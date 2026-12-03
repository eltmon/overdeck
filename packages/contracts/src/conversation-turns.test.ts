import { describe, expect, it } from "vitest"

import { isReviewerContextMessage, isSummaryForkMessage, isSyntheticUserRow, parseSlashCommandMessage } from "./conversation-synthetic-rows"
import { lastServerRowId, userTurns } from "./conversation-turns"

describe("lastServerRowId (PAN-5852 D-6)", () => {
  it("skips trailing optimistic, failed, command-result, scheduled and held rows", () => {
    const rows = [
      { id: "u1" },
      { id: "a1" },
      { id: "optimistic-123" },
      { id: "failed-abc" },
      { id: "command-result-1-0", commandResult: { ok: true } },
      { id: "scheduled-9", deliveryState: "scheduled" },
      { id: "u-held", deliveryState: "held" },
    ]
    expect(lastServerRowId(rows)).toBe("a1")
  })

  it("returns the last row when it came from the server", () => {
    expect(lastServerRowId([{ id: "u1" }, { id: "a1", deliveryState: "accepted" }])).toBe("a1")
  })

  it("returns null for an empty list or only local rows", () => {
    expect(lastServerRowId([])).toBeNull()
    expect(lastServerRowId([{ id: "optimistic-1" }])).toBeNull()
  })
})

describe("userTurns", () => {
  it("groups assistant rows under the user row that started the turn; system rows do not end a turn", () => {
    const at = (s: number) => new Date(Date.UTC(2026, 11, 2, 0, 0, s)).toISOString()
    expect(userTurns([
      { id: "u1", role: "user", createdAt: at(1) },
      { id: "a1", role: "assistant", createdAt: at(2) },
      { id: "s1", role: "system", createdAt: at(3) },
      { id: "a2", role: "assistant", createdAt: at(4) },
      { id: "u2", role: "user", createdAt: at(5) },
      { id: "a3", role: "assistant", createdAt: at(6) },
    ])).toEqual([
      { anchorId: "a2", assistantIds: ["a1", "a2"] },
      { anchorId: "a3", assistantIds: ["a3"] },
    ])
  })
})

describe("synthetic user rows (PAN-5852 D-4)", () => {
  it("recognises fork context, reviewer context and slash-command rows", () => {
    expect(isSummaryForkMessage("## Conversation Summary Fork\n...")).toBe(true)
    expect(isSummaryForkMessage("**Do not take any action.** This is context from a prior conversation fork. Read it")).toBe(true)
    expect(isReviewerContextMessage("# Review Context\nbody")).toBe(true)
    expect(parseSlashCommandMessage("  <command-name>/clear</command-name>")).toEqual({ command: "/clear" })
    expect(parseSlashCommandMessage("plain prompt")).toBeNull()
  })

  it("treats subagent, scheduled and held rows as synthetic and plain prompts as not", () => {
    expect(isSyntheticUserRow({ text: "hi", deliveryState: "subagent" })).toBe(true)
    expect(isSyntheticUserRow({ text: "hi", deliveryState: "scheduled" })).toBe(true)
    expect(isSyntheticUserRow({ text: "hi", deliveryState: "held" })).toBe(true)
    expect(isSyntheticUserRow({ text: "<command-name>/compact</command-name>" })).toBe(true)
    expect(isSyntheticUserRow({ text: "hi" })).toBe(false)
    expect(isSyntheticUserRow({ text: "hi", deliveryState: "accepted" })).toBe(false)
  })
})
