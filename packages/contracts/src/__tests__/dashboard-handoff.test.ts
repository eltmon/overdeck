import { describe, expect, it } from "vitest"
import { Option, Schema } from "effect"

import { BrowserStreamInput, BrowserViewerOutput } from "../browser-stream"
import {
  BOT_PLATFORM_IDS,
  dashboardHandoffPath,
  parseDashboardHandoffTarget,
} from "../dashboard-handoff"
import { parseDashboardHandoffTarget as parseFromIndex } from "../index"

// PAN-6219: the hand-off allow-list (FR-2) and its stream messages (D-9).

const parse = (pathAndQuery: string) =>
  parseDashboardHandoffTarget(new URL(pathAndQuery, "https://overdeck.localhost"))

describe("parseDashboardHandoffTarget", () => {
  it("is exported from the package index", () => {
    expect(parseFromIndex).toBe(parseDashboardHandoffTarget)
  })

  it("accepts /bots with no query", () => {
    expect(parse("/bots")).toEqual({ route: "bots", connect: null })
  })

  it("accepts /bots?connect=hermes", () => {
    expect(parse("/bots?connect=hermes")).toEqual({ route: "bots", connect: "hermes" })
  })

  it.each(BOT_PLATFORM_IDS.map((id) => [id]))("accepts connect=%s", (id) => {
    expect(parse(`/bots?connect=${id}`)).toEqual({ route: "bots", connect: id })
  })

  it("lists the eight Bots page platform ids in order", () => {
    expect([...BOT_PLATFORM_IDS]).toEqual([
      "hermes",
      "openclaw",
      "grok-build",
      "grok-bot",
      "xai-api",
      "chatgpt",
      "claude",
      "other-mcp",
    ])
  })

  it.each([
    ["/bots?connect=telegram"],
    ["/bots?connect="],
    ["/bots?connect=hermes&connect=claude"],
    ["/bots?other=1"],
    ["/bots?connect=hermes&x=1"],
    ["/bots#x"],
    ["/bots/"],
    ["/BOTS"],
    ["/settings"],
  ])("rejects %s", (pathAndQuery) => {
    expect(parse(pathAndQuery)).toBeNull()
  })
})

describe("dashboardHandoffPath", () => {
  it("builds the connect path", () => {
    expect(dashboardHandoffPath({ route: "bots", connect: "grok-bot" })).toBe("/bots?connect=grok-bot")
  })

  it("builds the bare path for connect null", () => {
    expect(dashboardHandoffPath({ route: "bots", connect: null })).toBe("/bots")
  })
})

describe("dashboardHandoff stream messages", () => {
  const decodeOutput = Schema.decodeUnknownOption(BrowserViewerOutput)
  const decodeInput = Schema.decodeUnknownOption(BrowserStreamInput)
  const offer = { type: "dashboardHandoff", id: "h1", route: "bots", origin: "https://shop.test" }

  it("decodes a dashboardHandoff output with a known platform", () => {
    expect(Option.isSome(decodeOutput({ ...offer, connect: "hermes" }))).toBe(true)
    expect(Option.isSome(decodeOutput({ ...offer, connect: null }))).toBe(true)
  })

  it("rejects an unknown platform or route", () => {
    expect(Option.isNone(decodeOutput({ ...offer, connect: "telegram" }))).toBe(true)
    expect(Option.isNone(decodeOutput({ ...offer, route: "settings", connect: null }))).toBe(true)
  })

  it("decodes the closed output", () => {
    expect(Option.isSome(decodeOutput({ type: "dashboardHandoffClosed", id: "h1" }))).toBe(true)
  })

  it("decodes the viewer's answer", () => {
    expect(Option.isSome(decodeInput({ type: "dashboardHandoff", id: "h1", open: true }))).toBe(true)
    expect(Option.isNone(decodeInput({ type: "dashboardHandoff", id: "h1" }))).toBe(true)
  })
})
