// NFR-1 of PAN-6732 against 24 hours of real events. The fixture is downsampled and rewritten from
// templates: real event shapes, order and times; no real titles, questions, ids or paths.
import { describe, expect, it } from "vitest"
import { audienceOf, composeFeed, createActivityFeedFold, type FeedRow, type FeedSourceEvent } from "../activity-feed"
import sample from "./fixtures/activity-24h-sample.json"

const events = sample as FeedSourceEvent[]
const NOW = Date.parse(events[events.length - 1]!.timestamp)

const NOISE: ReadonlyArray<readonly [family: string, text: RegExp]> = [
  ["phase timing", /\.phase=/i],
  ["request log", /MCP POST \/mcp/i],
  ["role-already-active echo", /role already (active|running)/i],
  ["singleton role start", /sequencer role started/i],
  ["reaper line", /idle Herdr shell pane|stack-idle-stopped/i],
  ["superseded retry", /agent-spawn-(stack-rebuild-failed|blocked-stack-unhealthy)|start deferred by|no longer retried/i],
]

const messageOf = (event: FeedSourceEvent): string =>
  event.type === "activity.entry" ? String((event.payload as { message: string }).message) : ""
const textOf = (row: FeedRow): string => (row.kind === "issue" ? row.summary : row.message)

function fold(input: readonly FeedSourceEvent[]): FeedRow[] {
  const feed = createActivityFeedFold()
  for (const event of input) feed.apply(event)
  return feed.rows()
}

describe("activity feed over the 24 h sample", () => {
  const rows = fold(events)

  it("the 24 h sample yields no feed row from a phase timing, request log, role-already-active echo, singleton role start, reaper line or superseded retry", () => {
    for (const [family, text] of NOISE) {
      const source = events.filter((event) => text.test(messageOf(event)))
      expect(source.length, `${family} rows in the fixture`).toBeGreaterThan(3)
      expect(rows.filter((row) => text.test(textOf(row))), family).toEqual([])
      // The check can fail: the same row marked `feed` does reach the feed and is caught.
      const marked = { ...source[0]!, payload: { ...(source[0]!.payload as object), audience: "feed" } }
      expect(fold([marked]).filter((row) => text.test(textOf(row))), `${family}, marked feed`).toHaveLength(1)
    }
  })

  it("no diagnostic or timeline row reaches the feed at any point of the day", () => {
    const feed = createActivityFeedFold()
    const leaked: string[] = []
    for (const event of events) {
      const key = feed.apply(event)
      if (!key || event.type !== "activity.entry" || audienceOf(event.payload as object) === "feed") continue
      const row = feed.row(key)
      // A quiet row may take a row off the feed, never put its own text there.
      if (row && NOISE.some(([, text]) => text.test(textOf(row)))) leaked.push(messageOf(event))
    }
    expect(leaked).toEqual([])
  })

  it("still shows what a person needs: merges, open questions and system rows", () => {
    const view = composeFeed(rows, { now: NOW })
    const stages = new Set(rows.flatMap((row) => (row.kind === "issue" ? row.trail.map((step) => step.stage) : [])))
    for (const stage of ["planning", "planned", "working", "in-review", "fixing-checks", "approved", "merged", "closed"] as const) {
      expect(stages, stage).toContain(stage)
    }
    expect(view.system.map((row) => row.family)).toContain("restart")
    expect(rows.length).toBeLessThan(events.length / 10)
  })
})
