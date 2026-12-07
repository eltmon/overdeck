import { describe, expect, it } from "vitest"
import { Option, Schema } from "effect"

import { BROWSER_STREAM_CLOSE as BROWSER_STREAM_CLOSE_FROM_PACKAGE } from "../index"
import {
  BROWSER_STREAM_CLOSE,
  BROWSER_STREAM_TEXT_LIMIT,
  BrowserStreamInput,
  BrowserViewerOutput,
} from "../browser-stream"

// PAN-6038: the server decodes every `/ws/browser` client message and drops what fails.

const decodeInput = Schema.decodeUnknownOption(BrowserStreamInput)
const encodeOutput = Schema.encodeUnknownSync(BrowserViewerOutput)
const decodeOutput = Schema.decodeUnknownSync(BrowserViewerOutput)

const VALID_INPUTS: ReadonlyArray<Record<string, unknown>> = [
  { type: "ack" },
  { type: "takeControl" },
  { type: "releaseControl" },
  { type: "stopLoading" },
  { type: "dialog", accept: true },
  { type: "dialog", accept: true, promptText: "Ada" },
  { type: "dialog", accept: true, authChallengeId: "auth-1", username: "ada", password: "pw" },
  {
    type: "mouse",
    action: "down",
    x: 10.5,
    y: 20,
    button: "left",
    buttons: 1,
    clickCount: 1,
    modifiers: 15,
  },
  { type: "mouse", action: "move", x: 0, y: 0, button: "none", buttons: 0, clickCount: 0, modifiers: 0 },
  { type: "mouse", action: "up", x: 1, y: 1, button: "forward", buttons: 0, clickCount: 3, modifiers: 8 },
  { type: "wheel", x: 5, y: 6, deltaX: 0, deltaY: -120.5, modifiers: 2 },
  { type: "key", action: "down", key: "Enter", code: "Enter", keyCode: 13, text: "\r", modifiers: 0 },
  { type: "key", action: "up", key: "a", code: "KeyA", modifiers: 4 },
  { type: "text", text: "héllo" },
  { type: "text", text: "x".repeat(BROWSER_STREAM_TEXT_LIMIT) },
  { type: "resize", width: 1280, height: 800 },
  { type: "navigate", url: "https://example.com/" },
  { type: "history", delta: -1 },
  { type: "history", delta: 1 },
  { type: "reload" },
  { type: "reload", ignoreCache: true },
  { type: "selectMenu", id: "select-1", index: 0 },
  { type: "externalApp", id: "app-1", open: false },
  // PAN-6051 (P15): the phone's editable probe.
  { type: "probe", x: 1, y: 2 },
]

const INVALID_INPUTS: ReadonlyArray<[string, unknown]> = [
  ["text over the limit", { type: "text", text: "x".repeat(BROWSER_STREAM_TEXT_LIMIT + 1) }],
  ["empty text", { type: "text", text: "" }],
  ["unknown type", { type: "teleport", x: 1, y: 1 }],
  ["probe without a finite point", { type: "probe", x: Number.POSITIVE_INFINITY, y: 1 }],
  ["no type", { accept: true }],
  [
    "mouse modifiers 16",
    { type: "mouse", action: "move", x: 0, y: 0, button: "none", buttons: 0, clickCount: 0, modifiers: 16 },
  ],
  [
    "mouse clickCount 4",
    { type: "mouse", action: "down", x: 0, y: 0, button: "left", buttons: 1, clickCount: 4, modifiers: 0 },
  ],
  [
    "mouse NaN coordinate",
    { type: "mouse", action: "move", x: Number.NaN, y: 0, button: "none", buttons: 0, clickCount: 0, modifiers: 0 },
  ],
  ["history delta 2", { type: "history", delta: 2 }],
  ["history delta 0", { type: "history", delta: 0 }],
  ["dialog prompt text over 4000", { type: "dialog", accept: true, promptText: "x".repeat(4_001) }],
  ["negative select index", { type: "selectMenu", id: "s", index: -1 }],
  ["empty navigate url", { type: "navigate", url: "" }],
  ["fractional resize", { type: "resize", width: 100.5, height: 100 }],
  ["not an object", "ack"],
]

const snapshot = {
  tabId: "tab-1",
  owner: { kind: "conversation", name: "conv-browser" },
  profileId: "default",
  executionHost: { kind: "local" },
  navStatus: { _tag: "Success", url: "https://example.com/", title: "Example" },
  lifecycle: { _tag: "Live" },
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  agent: null,
  createdAt: "2026-12-05T00:00:00.000Z",
  updatedAt: "2026-12-05T00:00:01.000Z",
}

const OUTPUTS: ReadonlyArray<Record<string, unknown>> = [
  { type: "tab", snapshot },
  { type: "viewport", width: 1280, height: 800 },
  {
    type: "control",
    canOperate: true,
    controller: "you",
    agent: null,
    generation: 0,
    dialog: null,
  },
  {
    type: "control",
    canOperate: true,
    controller: "agent",
    agent: { id: "agent-1", label: "PAN-6038 work" },
    generation: 3,
    dialog: {
      type: "auth",
      message: "Sign in to example.com",
      defaultValue: "",
      origin: "https://example.com",
      authChallengeId: "auth-1",
    },
  },
  { type: "fileChooser", id: "chooser-1", multiple: true, accept: "image/*" },
  { type: "fileChooserClosed", id: "chooser-1" },
  {
    type: "selectMenu",
    id: "select-1",
    options: [
      { label: "One", disabled: false },
      { label: "Two", disabled: true },
    ],
    selectedIndex: -1,
    x: 10,
    y: 20,
    width: 120.5,
    height: 24,
  },
  { type: "selectMenuClosed", id: "select-1" },
  {
    type: "externalApp",
    id: "app-1",
    url: "mailto:ada@example.com",
    scheme: "mailto",
    origin: "https://example.com",
  },
  { type: "externalAppClosed", id: "app-1" },
  { type: "popup", tabId: "tab-2" },
  { type: "stats", latencyMs: 42 },
  { type: "pointer", phase: "move", x: 120.5, y: 40, sequence: 1 },
  { type: "pointer", phase: "click", x: 0, y: 0, sequence: 2 },
  { type: "probe", x: 12.5, y: 40, editable: true },
  {
    type: "unavailable",
    reason: "engine_not_installed",
    message: "Chromium is not installed.",
    fixCommand: "pan browser setup",
  },
  {
    type: "unavailable",
    reason: "missing_libraries",
    message: "Chromium needs system libraries.",
    fixCommand: null,
    libraries: ["libnss3"],
  },
]

describe("BrowserStreamInput", () => {
  it.each(VALID_INPUTS.map((input) => [input.type, input] as const))(
    "decodes a valid %s input to the same object",
    (_type, input) => {
      expect(Option.getOrThrow(decodeInput(input))).toEqual(input)
    },
  )

  it("covers every input type of the contract", () => {
    expect(new Set(VALID_INPUTS.map((input) => input.type))).toEqual(
      new Set([
        "ack",
        "takeControl",
        "releaseControl",
        "dialog",
        "mouse",
        "wheel",
        "key",
        "text",
        "resize",
        "navigate",
        "history",
        "reload",
        "stopLoading",
        "selectMenu",
        "externalApp",
        "probe",
      ]),
    )
  })

  it.each(INVALID_INPUTS)("rejects %s", (_name, input) => {
    expect(Option.isNone(decodeInput(input))).toBe(true)
  })
})

describe("BrowserViewerOutput", () => {
  it.each(OUTPUTS.map((output) => [output.type, output] as const))(
    "encodes a %s output and decodes it back",
    (_type, output) => {
      const encoded = encodeOutput(output)
      expect(encoded).toEqual(output)
      expect(decodeOutput(JSON.parse(JSON.stringify(encoded)))).toEqual(output)
    },
  )

  it("decodes a tab snapshot without agent (pre-PAN-6042) to agent null", () => {
    const { agent: _agent, ...legacy } = snapshot
    const decoded = decodeOutput({ type: "tab", snapshot: legacy })
    expect(decoded.type === "tab" && decoded.snapshot.agent).toBeNull()
  })

  it("rejects a pointer output with an unknown phase or a NaN coordinate", () => {
    expect(() => decodeOutput({ type: "pointer", phase: "drag", x: 0, y: 0, sequence: 1 })).toThrow()
    expect(() => decodeOutput({ type: "pointer", phase: "move", x: Number.NaN, y: 0, sequence: 1 })).toThrow()
  })

  it("rejects an option label over the limit", () => {
    expect(() =>
      encodeOutput({
        type: "selectMenu",
        id: "s",
        options: [{ label: "x".repeat(151), disabled: false }],
        selectedIndex: 0,
        x: 0,
        y: 0,
        width: 1,
        height: 1,
      }),
    ).toThrow()
  })
})

describe("BROWSER_STREAM_CLOSE", () => {
  it("is exported from the @overdeck/contracts entry (index.ts) with the documented codes", () => {
    expect(BROWSER_STREAM_CLOSE_FROM_PACKAGE).toBe(BROWSER_STREAM_CLOSE)
    expect(BROWSER_STREAM_CLOSE_FROM_PACKAGE).toEqual({
      tabGone: 4404,
      unavailable: 4503,
      reconnect: 1012,
      revoked: 4401,
    })
  })
})
