import { describe, expect, it } from "vitest"
import {
  agentResumeFailureId,
  audienceOf,
  buildIssueTimeline,
  composeFeed,
  createActivityFeedFold,
  feedSentence,
  foldActivityFeed,
  rowNeedsAgentFor,
  type FeedIssueRow,
  type FeedSourceEvent,
} from "../activity-feed"
import { redMainEntryId, redMainWord } from "../red-main-entry"

const at = (time: string) => `2026-12-18T${time}:00.000Z`
const NOW = Date.parse(at("23:00"))

const journal = (time: string, issueId: string, type: string, data: Record<string, unknown> = {}): FeedSourceEvent => ({
  type: "pipeline.journal",
  timestamp: at(time),
  payload: { issueId, entry: { at: at(time), type, issueId, data } },
})
const planning = (time: string, issueId: string): FeedSourceEvent => ({
  type: "planning.started",
  timestamp: at(time),
  payload: { issueId },
})
const agent = (time: string, issueId: string, startedAt: string, agentId = `agent-${issueId.toLowerCase()}`): FeedSourceEvent => ({
  type: "agent.created",
  timestamp: at(time),
  payload: { agentId, issueId, agent: { id: agentId, startedAt: at(startedAt) } },
})
const entry = (time: string, payload: Record<string, unknown>): FeedSourceEvent => ({
  type: "activity.entry",
  timestamp: at(time),
  payload: { source: "dashboard", level: "info", ...payload },
})
const issueRows = (events: FeedSourceEvent[], now = NOW) =>
  foldActivityFeed(events, { now }).rows.filter((row): row is FeedIssueRow => row.kind === "issue")

describe("audienceOf", () => {
  it("reads a missing field as diagnostic", () => {
    expect(audienceOf({})).toBe("diagnostic")
    expect(audienceOf(null)).toBe("diagnostic")
    expect(audienceOf({ audience: "loud" })).toBe("diagnostic")
    expect(audienceOf({ audience: "feed" })).toBe("feed")
    expect(audienceOf({ audience: "timeline" })).toBe("timeline")
  })
})

describe("issue rows", () => {
  it("an issue that moves Planned → Working → In review → Approved → Merged is one row with a five-step trail", () => {
    const [row, ...rest] = issueRows([
      journal("10:00", "PAN-1", "planning.finalized"),
      journal("10:01", "PAN-1", "handoff.started", { agentId: "agent-pan-1" }),
      journal("11:00", "PAN-1", "review.requested", { note: "PR opened on o/r#12 — starting verification" }),
      journal("11:00", "PAN-1", "verification.started", { head: "abc" }),
      journal("11:05", "PAN-1", "verification.passed"),
      journal("11:20", "PAN-1", "review.verdict", { verdict: "APPROVED" }),
      journal("11:30", "PAN-1", "merge.completed", { reason: "GitHub PR #12 is merged" }),
    ])
    expect(rest).toEqual([])
    expect(row!.trail.map((step) => step.stage)).toEqual(["planned", "working", "in-review", "approved", "merged"])
    expect(row).toMatchObject({ stage: "merged", summary: "PR #12 merged.", prNumber: 12, at: at("11:30"), needsYou: false })
  })

  it("a work agent re-announced at a dashboard restart neither moves nor re-dates the row", () => {
    const events = [
      planning("09:00", "PAN-1"),
      journal("09:30", "PAN-1", "planning.finalized"),
      agent("09:31", "PAN-1", "09:30"),
      agent("10:00", "PAN-1", "09:30"),
    ]
    expect(issueRows(events)[0]).toMatchObject({ stage: "working", at: at("09:30") })
    const reviewed = [...events, journal("11:00", "PAN-1", "verification.started"), agent("12:00", "PAN-1", "09:30"), agent("12:30", "PAN-1", "12:29")]
    expect(issueRows(reviewed)[0]).toMatchObject({ stage: "in-review", at: at("11:00") })
  })

  it("a role agent is not the issue's work agent", () => {
    expect(issueRows([agent("10:00", "PAN-1", "10:00", "agent-pan-1-review")])).toEqual([])
  })

  it("names the failed check, then says the next review is a repeat", () => {
    const events = [
      journal("10:00", "PAN-1", "review.requested", { note: "Adopted PR #7 (feature/pan-1) into a pipeline workspace" }),
      journal("10:10", "PAN-1", "verification.failed", { failedCheck: "test", prNumber: 7 }),
    ]
    expect(issueRows(events)[0]).toMatchObject({
      stage: "fixing-checks",
      summary: "Checks failed on PR #7 (test). The failure went back to the work agent.",
    })
    expect(issueRows([...events, journal("10:30", "PAN-1", "verification.started")])[0]).toMatchObject({
      stage: "in-review",
      summary: "Review requested again on PR #7.",
    })
  })

  it("late checks and verdicts do not reopen a merged issue, and a new plan does", () => {
    const merged = [journal("10:00", "PAN-1", "merge.completed"), journal("10:05", "PAN-1", "verification.failed", { failedCheck: "test" })]
    expect(issueRows(merged)[0]).toMatchObject({ stage: "merged", summary: "The PR merged." })
    expect(issueRows([...merged, planning("12:00", "PAN-1")])[0]).toMatchObject({ stage: "planning" })
  })

  it("a question pins the issue until it is answered, then the stage returns", () => {
    const events = [
      journal("10:00", "PAN-1", "handoff.started"),
      journal("10:10", "PAN-1", "operator.decision-requested", { questionId: "q1", question: "Keep the chip?", options: ["Yes", "No"] }),
    ]
    const model = foldActivityFeed(events, { now: NOW })
    expect(model.rows).toEqual([])
    expect(model.needsYou).toEqual([expect.objectContaining({ stage: "needs-you", summary: "Keep the chip?" })])
    const answered = foldActivityFeed([...events, journal("10:20", "PAN-1", "operator.decision-answered", { questionId: "q1" })], { now: NOW })
    expect(answered.needsYou).toEqual([])
    expect(answered.rows).toEqual([expect.objectContaining({ stage: "working" })])
  })

  it("an escalation pins the issue until the pipeline moves again", () => {
    const events = [journal("10:00", "PAN-1", "verification.started"), journal("10:30", "PAN-1", "review.stall-escalated")]
    expect(foldActivityFeed(events, { now: NOW }).needsYou).toEqual([
      expect.objectContaining({ summary: "Review stalled and needs you." }),
    ])
    expect(foldActivityFeed([...events, journal("10:40", "PAN-1", "review.requested")], { now: NOW }).needsYou).toEqual([])
  })

  it("a stood-down handoff is not a failure; a gave-up handoff is", () => {
    expect(issueRows([journal("10:00", "PAN-1", "handoff.abandoned", { outcome: "stood-down" })])).toEqual([])
    const [row] = foldActivityFeed(
      [journal("10:00", "PAN-1", "handoff.abandoned", { outcome: "gave-up", attempt: 5, error: "The stack is down" })],
      { now: NOW },
    ).needsYou
    expect(row).toMatchObject({
      stage: "could-not-start",
      summary: "The work agent could not start after 5 tries: The stack is down.",
      retry: "agent-start",
    })
  })
})

describe("an issue the operator settles or starts over", () => {
  const status = (time: string, canonicalStatus: string, label: string): FeedSourceEvent => ({
    type: "issue.statusChanged",
    timestamp: at(time),
    payload: { issueId: "PAN-1", status: label, canonicalStatus },
  })
  const pinned: Record<string, FeedSourceEvent> = {
    "a start that gave up": journal("10:00", "PAN-1", "handoff.abandoned", { outcome: "gave-up" }),
    "an open question": journal("10:00", "PAN-1", "operator.decision-requested", { questionId: "q", question: "Which?", options: ["Yes", "No"] }),
    "an escalation": journal("10:00", "PAN-1", "review.stall-escalated"),
    "a final failure": entry("10:00", { id: "final-failure:agent-start:PAN-1", audience: "feed", needsYou: true, issueId: "PAN-1", message: "PAN-1 failed" }),
  }

  it.each(Object.entries(pinned))("canceling clears %s and shows the issue as canceled", (_name, event) => {
    expect(foldActivityFeed([event], { now: NOW }).needsYou).toHaveLength(1)
    const model = foldActivityFeed([event, status("10:10", "canceled", "Canceled")], { now: NOW })
    expect(model.needsYou).toEqual([])
    expect(model.rows).toEqual([expect.objectContaining({ stage: "closed", summary: "Canceled." })])
  })

  it.each(Object.entries(pinned))("a reset clears %s and takes the issue off the feed", (_name, event) => {
    const fold = createActivityFeedFold()
    fold.apply(event)
    expect(fold.apply(status("10:10", "todo", "Todo"))).toBe("issue:PAN-1")
    expect(fold.row("issue:PAN-1")).toBeNull()
    expect(fold.rows()).toEqual([])
  })

  it.each(["Planned", "To Do"])("the todo that finishing a plan reports (%s) erases nothing; the next one is a reset", (label) => {
    const events = [planning("10:00", "PAN-1"), journal("10:10", "PAN-1", "planning.finalized"), status("10:10", "todo", label)]
    expect(issueRows(events)[0]).toMatchObject({ stage: "planned", trail: [{ stage: "planning" }, { stage: "planned" }] })
    expect(issueRows([...events, status("10:20", "todo", "Todo")])).toEqual([])
  })

  it("after a reset an old agent stays gone, and a new attempt starts a new trail", () => {
    const events = [agent("10:00", "PAN-1", "09:59"), status("10:10", "todo", "Todo"), agent("10:20", "PAN-1", "09:59"), agent("10:21", "PAN-1", "09:30")]
    expect(issueRows(events)).toEqual([])
    expect(issueRows([...events, planning("10:30", "PAN-1")])[0]!.trail).toEqual([{ stage: "planning", at: at("10:30") }])
    expect(buildIssueTimeline("PAN-1", events).items.map((item) => item.text)).toEqual(["The issue was reset.", "Work agent started."])
  })
})

describe("feed Activity rows", () => {
  const failure = entry("10:00", {
    id: "final-failure:agent-start:PAN-1",
    audience: "feed",
    level: "error",
    needsYou: true,
    issueId: "PAN-1",
    message: "PAN-1 (Fix the (odd) thing) the work agent could not start: no containers",
  })

  it("a failed final-failure row is cleared by a same-id recovery", () => {
    expect(foldActivityFeed([failure], { now: NOW }).needsYou).toEqual([
      expect.objectContaining({
        stage: "could-not-start",
        summary: "The work agent could not start: no containers.",
        retry: "agent-start",
      }),
    ])
    const recovered = entry("10:30", { id: "final-failure:agent-start:PAN-1", audience: "timeline", issueId: "PAN-1", message: "PAN-1 started" })
    const model = foldActivityFeed([failure, recovered], { now: NOW })
    expect(model).toEqual({ needsYou: [], rows: [], system: [] })
  })

  it.each(["feedback-undelivered:PAN-1:x", "verification-feedback-undelivered:PAN-1:x", "flywheel-startable:PAN-1"])(
    "%s offers an agent, and a newer start of the issue's agent clears it",
    (id) => {
      const waiting = entry("10:00", { id, audience: "feed", level: "warn", needsYou: true, issueId: "PAN-1", message: "PAN-1 needs you: nobody has it", link: "/conv/a" })
      const row = foldActivityFeed([waiting], { now: NOW }).needsYou[0] as FeedIssueRow
      expect(row).toMatchObject({ stage: "needs-you", alertId: id, link: "/conv/a", retry: null })
      expect(rowNeedsAgentFor(row)).toBe(id.startsWith("flywheel") ? "work" : "feedback")
      expect(foldActivityFeed([waiting, agent("10:20", "PAN-1", "10:19")], { now: NOW }).needsYou).toEqual([])
      expect(foldActivityFeed([waiting, agent("10:20", "PAN-1", "09:00")], { now: NOW }).needsYou).toHaveLength(1)
    },
  )

  it("the row of a waiting start stays through its retries, offers a new start, and goes when the agent starts (PAN-8174)", () => {
    const waiting = entry("10:00", { id: "final-failure:agent-start:PAN-1", audience: "feed", needsYou: true, issueId: "PAN-1", message: "PAN-1: Docker has no free network for this workspace, so the work has not started. Overdeck keeps trying." })
    const events = [planning("09:00", "PAN-1"), journal("09:30", "PAN-1", "planning.finalized"), waiting, journal("10:01", "PAN-1", "handoff.retried", { attempt: 2 })]
    expect(foldActivityFeed(events, { now: NOW }).needsYou).toEqual([expect.objectContaining({
      summary: "Docker has no free network for this workspace, so the work has not started. Overdeck keeps trying.", retry: "agent-start",
    })])
    expect(foldActivityFeed([...events, agent("10:20", "PAN-1", "10:19")], { now: NOW }).needsYou).toEqual([])
  })

  it("a later stage clears an issue's failure", () => {
    const model = foldActivityFeed([failure, journal("10:30", "PAN-1", "handoff.started")], { now: NOW })
    expect(model.needsYou).toEqual([])
    expect(model.rows).toEqual([expect.objectContaining({ stage: "working" })])
  })

  it("a later start of an issue already in review clears the failure and keeps the stage; an older start does not", () => {
    const reviewed = [journal("09:00", "PAN-1", "verification.started"), failure]
    expect(foldActivityFeed([...reviewed, agent("10:05", "PAN-1", "08:00")], { now: NOW }).needsYou).toHaveLength(1)
    const model = foldActivityFeed([...reviewed, agent("10:20", "PAN-1", "10:19")], { now: NOW })
    expect(model.needsYou).toEqual([])
    expect(model.rows).toEqual([expect.objectContaining({ stage: "in-review", at: at("09:00") })])
  })

  it("an old agent re-announced after a restart does not undo a start that gave up", () => {
    const gaveUp = journal("10:00", "PAN-1", "handoff.abandoned", { outcome: "gave-up" })
    const needs = (startedAt: string) => foldActivityFeed([gaveUp, agent("10:30", "PAN-1", startedAt)], { now: NOW }).needsYou
    expect(needs("09:00")).toHaveLength(1)
    expect(needs("10:29")).toEqual([])
  })

  it("timeline and diagnostic rows never reach the feed", () => {
    const model = foldActivityFeed(
      [
        entry("10:00", { id: "a", audience: "timeline", issueId: "PAN-1", message: "PAN-1 cleanup done" }),
        entry("10:00", { id: "b", audience: "diagnostic", message: "start-agent.phase=spawn" }),
        entry("10:00", { id: "c", message: "stored before PAN-6732" }),
      ],
      { now: NOW },
    )
    expect(model).toEqual({ needsYou: [], rows: [], system: [] })
  })

  it("a lasting condition is one row that updates in place and leaves when it clears", () => {
    const report = (time: string, audience: string) =>
      entry(time, { id: "memory-governor:ep1", audience, message: `Memory is low at ${time}` })
    const model = foldActivityFeed([report("10:00", "feed"), report("10:01", "feed"), report("10:02", "feed")], { now: NOW })
    expect(model.system).toHaveLength(1)
    expect(model.system[0]).toMatchObject({ family: "memory", items: [{ since: at("10:00"), at: at("10:02") }] })
    expect(foldActivityFeed([report("10:00", "feed"), report("10:05", "timeline")], { now: NOW }).system).toEqual([])
  })

  it("the newest governor report replaces the last one, even under a new id after a restart", () => {
    const governor = (time: string, id: string, audience: string) =>
      entry(time, { id, audience, needsYou: audience === "feed", message: `Governor at ${time}` })
    const critical = governor("10:00", "memory-governor:ep1", "feed")
    const swapped = foldActivityFeed([critical, governor("10:05", "cpu-governor:ep2", "feed")], { now: NOW })
    expect(swapped.needsYou).toEqual([expect.objectContaining({ key: "entry:governor", family: "cpu" })])
    const restarted = foldActivityFeed([critical, governor("10:05", "memory-governor:ep3", "diagnostic")], { now: NOW })
    expect(restarted.needsYou).toEqual([])
  })

  it("a burst of refused MCP requests is one row per status", () => {
    const refused = (time: string, status: number, n: number) =>
      entry(time, { id: `mcp-refusal:${status}:${n}`, audience: "feed", message: `Public MCP POST /mcp ${status}` })
    const burst = [...Array.from({ length: 36 }, (_, i) => refused(`14:${i + 10}`, 429, i)), refused("14:50", 400, 99)]
    const { system } = foldActivityFeed(burst, { now: NOW })
    expect(system.map((row) => [row.key, row.items.length])).toEqual([
      ["system:entry:mcp-refusal:400", 1],
      ["system:entry:mcp-refusal:429", 1],
    ])
    expect(system[1]!.items[0]).toMatchObject({ since: at("14:10"), at: at("14:45") })
  })

  it("a newer start clears a start held for a dirty workspace", () => {
    const held = entry("10:00", { id: "agent-start-dirty-workspace:PAN-1", audience: "feed", needsYou: true, issueId: "PAN-1", message: "PAN-1 dirty" })
    const reviewed = [journal("09:00", "PAN-1", "verification.started"), held]
    expect(foldActivityFeed(reviewed, { now: NOW }).needsYou).toHaveLength(1)
    expect(foldActivityFeed([...reviewed, agent("10:20", "PAN-1", "10:19")], { now: NOW }).needsYou).toEqual([])
  })

  describe("an agent that resumes or stops (PAN-6848)", () => {
    const agentEvent = (time: string, type: string, payload: Record<string, unknown>): FeedSourceEvent =>
      ({ type, timestamp: at(time), payload: { agentId: "agent-pan-1", issueId: "PAN-1", ...payload } })
    const resumeFailed = (time: string) =>
      entry(time, { id: agentResumeFailureId("agent-pan-1"), issueId: "PAN-1", audience: "feed", level: "error", message: "agent-pan-1: resume failed" })
    const asked = (time: string, requestId: string, issueId: string | undefined = "PAN-1") => [
      agentEvent(time, "agent.permission_requested", { requestId, issueId }),
      entry(time, { id: `permission-request:${requestId}`, issueId, audience: "feed", needsYou: true, message: "Permission requested for Bash" }),
    ]

    it("a later resume of the same agent clears its failure and keeps the stage", () => {
      const before = [journal("10:00", "PAN-1", "review.requested", { prNumber: 12 }), resumeFailed("10:20")]
      const resumed = (agentId: string) => entry("10:40", { id: agentResumeFailureId(agentId), issueId: "PAN-1", audience: "diagnostic", message: `${agentId} resumed.` })
      expect(issueRows([...before, resumed("agent-pan-1-review")])).toMatchObject([{ stage: "failed" }])
      expect(issueRows([...before, resumed("agent-pan-1")])).toMatchObject([{ stage: "in-review", at: at("10:00") }])
    })

    it("a fresh start clears it too; the old agent re-announced does not", () => {
      const before = [journal("10:00", "PAN-1", "review.requested", { prNumber: 12 }), resumeFailed("10:20")]
      expect(issueRows([...before, agent("10:40", "PAN-1", "09:00")])).toMatchObject([{ stage: "failed" }])
      expect(issueRows([...before, agent("10:40", "PAN-1", "10:30")])).toMatchObject([{ stage: "in-review" }])
    })

    it("a work-agent start leaves another agent's failed resume alone", () => {
      const reviewFailed = entry("10:20", { id: agentResumeFailureId("agent-pan-1-review"), issueId: "PAN-1", audience: "feed", level: "error", message: "agent-pan-1-review: resume failed" })
      const before = [journal("10:00", "PAN-1", "review.requested", { prNumber: 12 }), reviewFailed]
      expect(issueRows([...before, agent("10:40", "PAN-1", "10:30")])).toMatchObject([{ stage: "failed" }])
      // With both rows open, the start clears only the work agent's.
      expect(issueRows([...before, resumeFailed("10:25"), agent("10:40", "PAN-1", "10:30")])).toMatchObject([{ stage: "failed", at: at("10:20") }])
    })

    it("a stopped agent's permission request leaves Needs you; another agent's stays", () => {
      const open = [journal("10:00", "PAN-1", "handoff.started"), ...asked("10:10", "r1"), ...asked("10:11", "r2")]
      const needs = (events: FeedSourceEvent[]) => foldActivityFeed(events, { now: NOW }).needsYou.map((row) => row.key)
      expect(needs(open)).toEqual(["issue:PAN-1"])
      expect(needs([...open, agentEvent("10:20", "agent.stopped", { agentId: "agent-pan-1-review" })])).toEqual(["issue:PAN-1"])
      // The stop names the agent's own issue, which is not always the one it asked about.
      expect(needs([...open, agentEvent("10:20", "agent.stopped", { issueId: "PAN-2" })])).toEqual([])
    })

    it("a request that names no issue is a system row, and leaves the same way", () => {
      const fold = createActivityFeedFold()
      for (const event of asked("10:10", "r1", "")) fold.apply(event)
      expect(fold.rows().map((row) => row.key)).toEqual(["entry:permission-request:r1"])
      expect(fold.apply(agentEvent("10:20", "agent.stopped", {}))).toBe("entry:permission-request:r1")
      expect(fold.rows()).toEqual([])
    })

    it.each(["PAN-1", ""])("a permission row stored after its agent stopped does not show (issue %j)", (issueId) => {
      const fold = createActivityFeedFold()
      const [request, row] = asked("10:10", "r1", issueId)
      fold.apply(request!)
      fold.apply(agentEvent("10:10", "agent.stopped", {}))
      expect(fold.apply(row!)).toBeNull()
      expect(fold.rows()).toEqual([])
      // The same agent, started again, asks again.
      for (const event of asked("10:30", "r2", issueId)) fold.apply(event)
      expect(fold.rows()).toMatchObject([{ needsYou: true, at: at("10:30") }])
    })
  })

  it("a cost limit is a system row, not a failure of the issue that reached it", () => {
    const model = foldActivityFeed(
      [
        journal("09:00", "PAN-1", "handoff.started"),
        entry("10:00", { id: "cost-alert:issue:PAN-1", audience: "feed", level: "error", issueId: "PAN-1", message: "PAN-1 reached its limit" }),
      ],
      { now: NOW },
    )
    expect(model.rows).toEqual([expect.objectContaining({ stage: "working" })])
    expect(model.system).toEqual([expect.objectContaining({ family: "cost" })])
  })

  it("eleven restarts on one day render as one system row", () => {
    const restarts = Array.from({ length: 11 }, (_, i) =>
      entry(`12:${String(i + 10)}`, { id: `dashboard-restart:${i}`, audience: "feed", message: "Dashboard restarted", issueId: i === 3 ? "PAN-9" : undefined }),
    )
    const model = foldActivityFeed(restarts, { now: NOW })
    expect(model.rows).toEqual([])
    expect(model.system).toHaveLength(1)
    expect(model.system[0]!.items).toHaveLength(11)
  })
})

describe("composeFeed", () => {
  const burst = ["01", "02", "03", "05", "07", "08"].map((m, i) => planning(`10:${m}`, `PAN-${i + 1}`))

  it("six planning starts in eight minutes render as one group; a later stage fact removes the issue from the group", () => {
    const [group, ...rest] = foldActivityFeed(burst, { now: NOW }).rows
    expect(rest).toEqual([])
    expect(group).toMatchObject({ kind: "group", stage: "planning", at: at("10:08") })
    expect(group!.kind === "group" && group!.members.map((m) => m.issueId)).toEqual(["PAN-6", "PAN-5", "PAN-4", "PAN-3", "PAN-2", "PAN-1"])
    const after = foldActivityFeed([...burst, journal("10:20", "PAN-2", "handoff.started")], { now: NOW }).rows
    expect(after.map((row) => row.kind)).toEqual(["issue", "group"])
    expect(after[1]!.kind === "group" && after[1]!.members).toHaveLength(5)
  })

  it("two starts, or starts spread past the window, stay separate rows", () => {
    expect(foldActivityFeed(burst.slice(0, 2), { now: NOW }).rows.map((row) => row.kind)).toEqual(["issue", "issue"])
    const spread = [planning("10:00", "PAN-1"), planning("10:20", "PAN-2"), planning("10:40", "PAN-3")]
    expect(foldActivityFeed(spread, { now: NOW }).rows.map((row) => row.kind)).toEqual(["issue", "issue", "issue"])
  })

  it("a bulk close-out is one group, and an issue that merged first keeps its own row", () => {
    const closed = (time: string, issueId: string): FeedSourceEvent => ({
      type: "issue.statusChanged",
      timestamp: at(time),
      payload: { issueId, canonicalStatus: "done" },
    })
    const { rows } = foldActivityFeed(
      [
        journal("09:50", "PAN-9", "merge.completed", { reason: "GitHub PR #40 is merged" }),
        ...["PAN-1", "PAN-2", "PAN-3", "PAN-9"].map((id, i) => closed(`10:0${i}`, id)),
      ],
      { now: NOW },
    )
    expect(rows).toEqual([
      expect.objectContaining({ kind: "issue", issueId: "PAN-9", summary: "PR #40 merged and the issue is closed." }),
      expect.objectContaining({ kind: "group", stage: "closed" }),
    ])
  })

  // PAN-7108 (WI-9): a kept ticket's merge-close summary says Overdeck closed it
  // out, never that the issue itself is closed (the tracker owns that).
  it("says Overdeck closed it out, not that the issue is closed, for a kept ticket", () => {
    const { rows } = foldActivityFeed(
      [
        journal("09:50", "PAN-9", "merge.completed", { reason: "GitHub PR #40 is merged" }),
        { type: "issue.statusChanged", timestamp: at("10:00"), payload: { issueId: "PAN-9", canonicalStatus: "done", ticketStatusKept: true } },
      ],
      { now: NOW },
    )
    expect(rows).toEqual([
      expect.objectContaining({ kind: "issue", issueId: "PAN-9", summary: "PR #40 merged and Overdeck closed it out." }),
    ])
  })

  it("a project shows its own issues and no system rows", () => {
    const fold = createActivityFeedFold({ resolveProject: (id) => (id.startsWith("PAN-") ? "overdeck" : "krux") })
    for (const event of [planning("10:00", "PAN-1"), planning("10:00", "KRUX-1"), entry("10:00", { id: "x", audience: "feed", message: "Access token created" })]) {
      fold.apply(event)
    }
    const all = composeFeed(fold.rows(), { now: NOW })
    expect([all.rows.length, all.system.length]).toEqual([2, 1])
    const one = composeFeed(fold.rows(), { now: NOW, projectKey: "krux" })
    expect(one.rows).toEqual([expect.objectContaining({ issueId: "KRUX-1" })])
    expect(one.system).toEqual([])
  })

  it("an issue that needs the operator outlives the day; a system row does not", () => {
    const fold = createActivityFeedFold()
    fold.apply(journal("10:00", "PAN-1", "operator.decision-requested", { questionId: "q", question: "Which one?", options: ["Yes", "No"] }))
    fold.apply(entry("10:00", { id: "x", audience: "feed", needsYou: true, message: "Supervisor down" }))
    const threeDays = Date.parse(at("10:00")) + 3 * 24 * 60 * 60 * 1000
    expect(composeFeed(fold.rows(), { now: threeDays }).needsYou.map((row) => row.key)).toEqual(["issue:PAN-1"])
    expect(fold.prune(threeDays)).toEqual(["entry:x"])
    expect(fold.prune(threeDays + 5 * 24 * 60 * 60 * 1000)).toEqual(["issue:PAN-1"])
  })

  it("a machine condition stays while it lasts, however long ago it was reported", () => {
    const day = 24 * 60 * 60 * 1000
    const ids = ["memory-governor:e1", "supervisor-unreachable", "disk-alert:/"]
    const fold = createActivityFeedFold()
    for (const id of ids) fold.apply(entry("10:00", { id, audience: "feed", needsYou: id === "memory-governor:e1", message: "Still so" }))
    fold.apply(entry("10:00", { id: "runaway-process:500", audience: "feed", message: "yes has burned 10 CPU-min" }))
    const threeDays = Date.parse(at("10:00")) + 3 * day
    expect(fold.prune(threeDays)).toEqual(["entry:runaway-process:500"])
    const feed = composeFeed(fold.rows(), { now: threeDays })
    expect(feed.needsYou.map((row) => row.key)).toEqual(["entry:governor"])
    expect(feed.system).toHaveLength(2)

    const clear = (id: string): FeedSourceEvent => ({ ...entry("10:00", { id, audience: "diagnostic", message: "Over" }), timestamp: new Date(threeDays).toISOString() })
    for (const id of ids) fold.apply(clear(id))
    expect(fold.rows()).toEqual([])
  })

  it("a red main stays in the feed until it is green, unlike the news about it (PAN-7478)", () => {
    const fold = createActivityFeedFold()
    const id = redMainEntryId("O/r", 77, "again")
    fold.apply(entry("10:00", { id, audience: "feed", needsYou: true, message: "main is broken" }))
    fold.apply(entry("10:00", { id: "red-main-ended:O/r:aaa", audience: "feed", message: "main is green again" }))
    const threeDays = Date.parse(at("10:00")) + 3 * 24 * 60 * 60 * 1000
    expect(fold.prune(threeDays)).toEqual(["entry:red-main-ended:O/r:aaa"])
    expect(composeFeed(fold.rows(), { now: threeDays }).needsYou.map((row) => row.key)).toEqual([`entry:${id}`])
    expect(fold.prune(threeDays + 30 * 24 * 60 * 60 * 1000)).toEqual([])
    expect([redMainWord(fold.rows(), "o/R"), redMainWord(fold.rows(), "o/other")]).toEqual(["stuck", null])
    fold.apply(entry("10:01", { id, audience: "diagnostic", message: "Over" }))
    expect(redMainWord(fold.rows(), "O/r")).toBeNull()
  })

  it("an issue that comes back after its row aged out reads the same as after a restart", () => {
    const day = 24 * 60 * 60 * 1000
    const merged = journal("10:00", "PAN-1", "merge.completed", { reason: "GitHub PR #12 is merged" })
    const later = new Date(Date.parse(at("10:00")) + 2 * day).toISOString()
    const closed: FeedSourceEvent = { type: "issue.statusChanged", timestamp: later, payload: { issueId: "PAN-1", canonicalStatus: "done" } }
    const live = createActivityFeedFold()
    live.apply(merged)
    expect(live.prune(Date.parse(later) - 1)).toEqual(["issue:PAN-1"])
    expect(live.rows()).toEqual([])
    live.apply(closed)
    const restarted = createActivityFeedFold()
    restarted.apply(merged)
    restarted.apply(closed)
    expect(live.rows()).toEqual(restarted.rows())
    expect(live.rows()).toEqual([expect.objectContaining({ summary: "PR #12 merged and the issue is closed." })])
  })

  it("rows older than the window are pruned and not shown", () => {
    const fold = createActivityFeedFold()
    fold.apply(planning("10:00", "PAN-1"))
    const later = Date.parse(at("10:00")) + 25 * 60 * 60 * 1000
    expect(composeFeed(fold.rows(), { now: later }).rows).toEqual([])
    expect(fold.prune(later)).toEqual(["issue:PAN-1"])
    expect(fold.rows()).toEqual([])
  })
})

describe("feedSentence", () => {
  it("drops the id, the stamped title and the needs-you lead-in", () => {
    expect(feedSentence("PAN-12 (Title (v2)) needs you: PR #3 was not reviewed", "PAN-12")).toBe("PR #3 was not reviewed.")
    expect(feedSentence("PAN-123: other", "PAN-12")).toBe("PAN-123: other.")
    expect(feedSentence("PAN-12", "PAN-12")).toBe("PAN-12.")
  })
})

describe("buildIssueTimeline", () => {
  const asked = journal("10:10", "PAN-1", "operator.decision-requested", { questionId: "q", question: "Which one?", options: ["Yes", "No"] })

  it.each([
    ["an answer", journal("10:20", "PAN-1", "operator.decision-answered", { questionId: "q" }), "The question was answered.", null],
    ["a verification while in review", journal("10:20", "PAN-1", "verification.started"), "Verification started.", null],
    ["the merge of a part, with the question still open", journal("10:20", "PAN-1", "merge.completed"), "Merge completed.", "merged"],
  ])("keeps a question after it ends, and names what ended it: %s", (_name, later, text, stage) => {
    // A merge keeps this question; the history still names the merge, not the question.
    const { items } = buildIssueTimeline("PAN-1", [journal("10:00", "PAN-1", "review.requested"), asked, later])
    expect(items.slice(0, 2)).toEqual([
      expect.objectContaining({ at: at("10:20"), text, stage }),
      expect.objectContaining({ at: at("10:10"), text: "Which one?" }),
    ])
  })

  it("lists stage facts and feed or timeline rows newest first, without diagnostics or other issues", () => {
    const { trail, items } = buildIssueTimeline("pan-1", [
      planning("09:00", "PAN-1"),
      planning("09:01", "PAN-2"),
      entry("09:02", { id: "d", audience: "diagnostic", issueId: "PAN-1", message: "PAN-1 phase" }),
      journal("09:10", "PAN-1", "planning.finalized"),
      journal("09:11", "PAN-1", "stack.reclaimed"),
      entry("09:12", { id: "t", audience: "timeline", issueId: "PAN-1", message: "PAN-1: labels updated" }),
      agent("09:20", "PAN-1", "09:13"),
      agent("09:30", "PAN-1", "09:13"),
    ])
    expect(trail.map((step) => step.stage)).toEqual(["planning", "planned", "working"])
    expect(items.map((item) => [item.stage, item.text])).toEqual([
      ["working", "Work agent started."],
      [null, "Labels updated."],
      [null, "The idle workspace stack was stopped."],
      ["planned", "Planning finished."],
      ["planning", "Planning started."],
    ])
  })

  it("keeps a failed resume after the agent resumes; a timeline row still replaces its request", () => {
    const { items } = buildIssueTimeline("PAN-1", [
      entry("10:00", { id: agentResumeFailureId("agent-pan-1"), issueId: "PAN-1", audience: "feed", level: "error", message: "agent-pan-1: session drift" }),
      entry("10:05", { id: agentResumeFailureId("agent-pan-1"), issueId: "PAN-1", audience: "diagnostic", level: "success", message: "agent-pan-1 resumed." }),
      entry("10:10", { id: "permission-request:r1", issueId: "PAN-1", audience: "feed", needsYou: true, message: "Permission requested for Bash" }),
      entry("10:11", { id: "permission-request:r1", issueId: "PAN-1", audience: "timeline", message: "Permission allowed for Bash" }),
    ])
    expect(items.map((item) => [item.at, item.level, item.text])).toEqual([
      [at("10:11"), "info", "Permission allowed for Bash."],
      [at("10:00"), "error", expect.stringContaining("session drift")],
    ])
  })
})
