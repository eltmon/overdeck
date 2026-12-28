import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import {
  FlywheelDerivedStatus,
  TickMarker,
  decodeFlywheelDerivedStatus,
  needsYouAnswerMessage,
  needsYouItemKey,
  needsYouPlainText,
  needsYouTick,
  parseNeedsYouAnswer,
  parseNeedsYouTarget,
  splitNeedsYouItems,
} from "../flywheel-derived"

const running = {
  run: "running",
  conversation: {
    name: "conv-flywheel",
    id: 42,
    title: "Flywheel",
    model: "claude-opus-5-5",
    harness: "claude-code",
    cwd: "/repos/overdeck",
    createdAt: "2026-09-23T08:00:00.000Z",
    sessionAlive: true,
  },
  lastTick: {
    tick: 3,
    pick: "PAN-3964",
    phase: "watch",
    inFlight: ["PAN-3964", "PAN-3920"],
    needsYou: null,
    at: "2026-09-23T10:00:00.000Z",
  },
  freshness: "live",
  policies: { auto_pickup_backlog: false, require_uat_before_merge: true, merge_train_enabled: false },
  inFlight: [
    {
      issueId: "PAN-3964",
      title: "The flywheel page",
      state: "in-review",
      liveAgents: 1,
      inTick: true,
      pr: { url: "https://github.com/eltmon/overdeck/pull/1", number: 1, reviewState: "review-requested", checks: "pending", mergeable: null },
      lastJournal: { at: "2026-09-23T09:59:00.000Z", type: "review.dispatched", source: "pan-done" },
    },
    { issueId: "PAN-3920", title: null, trackerUnknown: true, strike: true, state: "working", liveAgents: 0, inTick: false, lastJournal: null },
  ],
  agents: [{ issueId: "PAN-3964", role: "work", harness: "claude-code", model: "claude-opus-5-5", state: "working" }],
  inFlightSource: "tick",
  orderBook: { id: "book-1", name: "September", status: "running", landed: 2, total: 5 },
  projectRoot: "/repos/overdeck",
  generatedAt: "2026-09-23T10:00:05.000Z",
}

describe("FlywheelDerivedStatus (PAN-3964 FR-1)", () => {
  it("decodes a running status and round-trips through JSON", () => {
    const decoded = decodeFlywheelDerivedStatus(running)
    expect(decoded.run).toBe("running")
    expect(decodeFlywheelDerivedStatus(JSON.parse(JSON.stringify(decoded)))).toEqual(decoded)
  })

  it("decodes the idle shape (no conversation, no tick, no book)", () => {
    const idle = { ...running, run: "idle", conversation: null, lastTick: null, freshness: null, inFlight: [], orderBook: null }
    expect(decodeFlywheelDerivedStatus(idle).conversation).toBeNull()
  })

  it("rejects a running conversation with no createdAt (PAN-4199 ac2)", () => {
    const { createdAt: _dropped, ...conversation } = running.conversation
    expect(() => decodeFlywheelDerivedStatus({ ...running, conversation })).toThrow()
  })

  it("rejects a stored-run shape", () => {
    expect(() => decodeFlywheelDerivedStatus({ ...running, run: "complete" })).toThrow()
  })

  it("rejects a non-literal strike value", () => {
    const inFlight = [{ ...running.inFlight[0], strike: "yes" }, running.inFlight[1]]
    expect(() => decodeFlywheelDerivedStatus({ ...running, inFlight })).toThrow()
  })

  it("TickMarker rejects an unknown phase at the schema layer", () => {
    const decode = Schema.decodeUnknownSync(TickMarker)
    expect(() => decode({ tick: 1, pick: null, phase: "dance", inFlight: [], needsYou: null })).toThrow()
    expect(decode({ tick: 1, pick: null, phase: "idle", inFlight: [], needsYou: null }).phase).toBe("idle")
  })

  it("exports the schema", () => {
    expect(FlywheelDerivedStatus).toBeDefined()
  })
})

describe("splitNeedsYouItems (PAN-5198)", () => {
  it("splits on ';', trims, and drops empty pieces", () => {
    expect(splitNeedsYouItems("a; b ;; c")).toEqual(["a", "b", "c"])
  })

  it("returns [] for null, undefined and ''", () => {
    expect(splitNeedsYouItems(null)).toEqual([])
    expect(splitNeedsYouItems(undefined)).toEqual([])
    expect(splitNeedsYouItems("")).toEqual([])
  })

  it("collapses duplicates by key to the first spelling", () => {
    expect(splitNeedsYouItems("Merge PR #7; merge pr #7 ")).toEqual(["Merge PR #7"])
  })

  it("needsYouItemKey trims and lower-cases", () => {
    expect(needsYouItemKey("  PR #7 Merge ")).toBe("pr #7 merge")
  })

  it("decodeFlywheelDerivedStatus accepts a status with and without needsYouItems", () => {
    const withItems = {
      ...running,
      lastTick: {
        ...running.lastTick,
        needsYouItems: [{ text: "merge PR #7", firstRaisedTick: 2, firstRaisedAt: "2026-09-23T09:00:00.000Z" }],
      },
    }
    expect(() => decodeFlywheelDerivedStatus(withItems)).not.toThrow()
    expect(() => decodeFlywheelDerivedStatus(running)).not.toThrow()
  })
})

describe("parseNeedsYouTarget (PAN-5239)", () => {
  it("parses a trailing <https://…> target off the label", () => {
    expect(parseNeedsYouTarget("upload AAB <https://play.google.com/console/x>")).toEqual({
      label: "upload AAB",
      target: "https://play.google.com/console/x",
    })
  })

  it("returns no target key when there is nothing in angle brackets", () => {
    expect(parseNeedsYouTarget("upload AAB")).toEqual({ label: "upload AAB" })
  })

  it("treats a non-http(s) scheme in angle brackets as plain text", () => {
    expect(parseNeedsYouTarget("run it <javascript:alert(1)>")).toEqual({
      label: "run it <javascript:alert(1)>",
    })
    expect(parseNeedsYouTarget("<ftp://x>")).toEqual({ label: "<ftp://x>" })
  })

  it("treats an empty label as no target", () => {
    expect(parseNeedsYouTarget("<https://x.test>")).toEqual({ label: "<https://x.test>" })
  })

  it("needsYouItemKey ignores the target", () => {
    expect(needsYouItemKey("Upload AAB <https://a.test>")).toBe(needsYouItemKey("upload aab"))
  })

  it("documents that ';' inside a URL is unsupported: it splits the item first", () => {
    const items = splitNeedsYouItems("open <https://x.test/a;b>")
    expect(items).toEqual(["open <https://x.test/a", "b>"])
    for (const item of items) {
      expect(parseNeedsYouTarget(item).target).toBeUndefined()
    }
  })
})

describe("needsYouTick (PAN-5666)", () => {
  const previousRun = {
    conversation: { name: "conv-flywheel~aaaaaaaa", id: 41, createdAt: "2026-09-22T08:00:00.000Z", endedAt: null },
    lastTick: {
      tick: 131,
      pick: null,
      phase: "watch" as const,
      inFlight: ["PAN-5649"],
      needsYou: "rotate the leaked secrets",
      at: "2026-09-23T07:00:00.000Z",
      messageId: "old-msg",
      needsYouItems: [{
        text: "rotate the leaked secrets",
        firstRaisedTick: 120,
        firstRaisedAt: "2026-09-23T05:00:00.000Z",
        firstRaisedMessageId: "old-raise",
        context: "MIN-1157 leaked data.",
      }],
    },
    stoppedCleanly: false,
  }

  it("decodes a status carrying previousRun", () => {
    expect(decodeFlywheelDerivedStatus({ ...running, previousRun }).previousRun?.lastTick.tick).toBe(131)
  })

  it("shows the previous run's items, without message ids, until the current run ticks", () => {
    const tick = needsYouTick({ lastTick: null, previousRun })
    expect(tick?.tick).toBe(131)
    expect(tick).not.toHaveProperty("messageId")
    expect(tick?.needsYouItems).toEqual([
      { text: "rotate the leaked secrets", firstRaisedTick: 120, firstRaisedAt: "2026-09-23T05:00:00.000Z", context: "MIN-1157 leaked data." },
    ])
  })

  it("needsYouTick keeps the answer of an item from the run before (PAN-7710)", () => {
    const answer = { text: "Done", at: "2026-09-23T06:00:00.000Z" }
    const [item] = previousRun.lastTick.needsYouItems
    const lastTick = { ...previousRun.lastTick, needsYouItems: [{ ...item!, answer }] }
    expect(needsYouTick({ lastTick: null, previousRun: { ...previousRun, lastTick } })?.needsYouItems?.[0]?.answer).toEqual(answer)
  })

  it("takes the current run's tick once it exists", () => {
    const current = decodeFlywheelDerivedStatus(running).lastTick
    expect(needsYouTick({ lastTick: current, previousRun })).toBe(current)
  })

  it("is null with no tick in either run", () => {
    expect(needsYouTick({ lastTick: null })).toBeNull()
    expect(needsYouTick({ lastTick: null, previousRun: null })).toBeNull()
  })
})

describe("needsYouPlainText (PAN-7710)", () => {
  it("drops marks and addresses and keeps link text", () => {
    expect(needsYouPlainText("**Read** [the plan](https://x.test/a_(b)?c=1) and `run`  __it__ <https://x.test/y>")).toBe("Read the plan and run it")
    expect(needsYouPlainText("![a chart](https://x.test/c.png) shows 2 * 3, snake_case and [ ]")).toBe("a chart shows 2 * 3, snake_case and [ ]")
  })
})

describe("the answer to a needs-you item (PAN-7710)", () => {
  const ITEM = "Upload the AAB  <https://play.google.com/console/x>"

  it("parseNeedsYouAnswer reads what needsYouAnswerMessage writes, also inside pasted_content, and returns null for other text", () => {
    const message = needsYouAnswerMessage(ITEM, " Done.\nIt took\n\ntwo tries. ")
    expect(message).toBe("Operator answered your needs-you item:\n\nItem: Upload the AAB\nAnswer: Done.\nIt took\n\ntwo tries.")
    const read = { key: needsYouItemKey(ITEM), answer: "Done.\nIt took\n\ntwo tries." }
    expect(parseNeedsYouAnswer(message)).toEqual(read)
    expect(parseNeedsYouAnswer(`<pasted_content id="13bc">\n${message}\n</pasted_content id="13bc">\n\nmore`)).toEqual(read)
    expect(parseNeedsYouAnswer(`From the operator.\r\n${message.replaceAll("\n", "\r\n")}`)).toEqual(read)
    expect(parseNeedsYouAnswer("Please merge it.")).toBeNull()
    // The skill names the header in a sentence.
    expect(parseNeedsYouAnswer("a message that starts `Operator answered your needs-you item:` and names the item. Item: x Answer: y")).toBeNull()
  })

  it.each(["send  the\tfile", "x <https://a.test> <https://b.test>", "Merge PR #7 <https://a.test>"])(
    "an answer to %j is read back as an answer to that item", (item) => {
      expect(parseNeedsYouAnswer(needsYouAnswerMessage(item, "yes"))).toEqual({ key: needsYouItemKey(item), answer: "yes" })
    })

  it("keeps an item with marks readable, and ends before a next answer", () => {
    const text = `${needsYouAnswerMessage("**Pick** a name", "Overdeck")}\n${needsYouAnswerMessage("other", "no")}`
    expect(parseNeedsYouAnswer(text)).toEqual({ key: "**pick** a name", answer: "Overdeck" })
  })
})
