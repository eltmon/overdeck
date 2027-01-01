import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { Option, Schema } from "effect"

import { BrowserAutomationActInput as BrowserAutomationActInputFromPackage } from "../index"
import {
  BROWSER_AGENT_ERROR_CODES,
  BROWSER_AGENT_ERROR_STATUS,
  BROWSER_AUTOMATION_ACTIONS,
  BROWSER_AUTOMATION_MAX_TIMEOUT_MS,
  BrowserAgentAccessSettings,
  BrowserAgentAccessUpdate,
  BrowserAgentErrorCode,
  BrowserAutomationActInput,
  BrowserAutomationActInputs,
  type BrowserAutomationAction,
  BrowserAutomationNavigateInput,
  BrowserAutomationOpenInput,
  BrowserAutomationQuery,
  BrowserAutomationResizeInput,
  BrowserAutomationSnapshotFlags,
  BrowserAutomationSnapshotInput,
  BrowserAutomationTarget,
  BrowserAutomationWaitForInput,
} from "../browser-automation"
import { fixedViewportSize } from "../browser-chrome"
import { resolveBrowserViewport } from "../browser-viewport-presets"

// PAN-6042: the agent browser contract decodes every action, target and flag, and caps timeouts at 50 s.

const decodes = <S extends Schema.Top>(schema: S, input: unknown) =>
  Option.isSome(Schema.decodeUnknownOption(schema as never)(input))
const decode = <S extends Schema.Top>(schema: S, input: unknown) =>
  Schema.decodeUnknownSync(schema as never)(input) as S["Type"]

const ref = { ref: "aria-ref=3-e12" }
const point = { x: 10, y: 20.5 }

/** One valid input per action, accepted by both the flat and the strict schema. */
const VALID_ACTIONS: Record<BrowserAutomationAction, Record<string, unknown>> = {
  click: { target: ref, button: "right", clickCount: 2 },
  dblclick: { target: { selector: "button.save" } },
  type: { target: ref, text: "hello", clear: true },
  fill: { target: { selector: "xpath=//input[@name='q']" }, value: "query" },
  insertText: { text: "pasted" },
  clear: { target: ref },
  selectAll: {},
  hover: { target: point },
  focus: { target: ref },
  check: { target: { find: { by: "label", value: "Remember me" } } },
  uncheck: { target: ref },
  select: { target: ref, values: ["a", "b"] },
  drag: { source: ref, target: { selector: "#drop" } },
  upload: { paths: ["/home/user/file.txt"] },
  press: { key: "Enter", modifiers: ["Control"] },
  scroll: { deltaY: 400 },
  scrollIntoView: { target: ref },
  highlight: { target: ref },
  mouseMove: { target: point },
  mouseDown: { target: point, button: "left" },
  mouseUp: { target: point },
  wheel: { target: point, deltaX: -50 },
}

describe("BrowserAutomationActInput", () => {
  it("is exported from the package index", () => {
    expect(BrowserAutomationActInputFromPackage).toBe(BrowserAutomationActInput)
  })

  it("lists 22 actions and a strict input for each", () => {
    expect(BROWSER_AUTOMATION_ACTIONS).toHaveLength(22)
    expect(Object.keys(BrowserAutomationActInputs).sort()).toEqual([...BROWSER_AUTOMATION_ACTIONS].sort())
  })

  it.each(BROWSER_AUTOMATION_ACTIONS)("decodes the %s action through the flat and strict inputs", (action) => {
    const input = { action, tabId: "tab-1", expectUrl: "https://example.com/", ...VALID_ACTIONS[action] }
    expect(decode(BrowserAutomationActInput, input).action).toBe(action)
    const { action: _action, ...fields } = input
    expect(decodes(BrowserAutomationActInputs[action], fields)).toBe(true)
  })

  it("rejects an unknown action", () => {
    expect(decodes(BrowserAutomationActInput, { action: "exec", target: ref })).toBe(false)
    expect(decodes(BrowserAutomationActInput, {})).toBe(false)
  })

  it("rejects strict inputs that miss what the action needs", () => {
    expect(decodes(BrowserAutomationActInputs.click, {})).toBe(false)
    expect(decodes(BrowserAutomationActInputs.fill, { target: ref })).toBe(false)
    expect(decodes(BrowserAutomationActInputs.focus, { target: point })).toBe(false)
    expect(decodes(BrowserAutomationActInputs.mouseMove, { target: ref })).toBe(false)
    expect(decodes(BrowserAutomationActInputs.scroll, {})).toBe(false)
    expect(decodes(BrowserAutomationActInputs.wheel, { target: point })).toBe(false)
    expect(decodes(BrowserAutomationActInputs.click, { target: ref, clickCount: 4 })).toBe(false)
    expect(
      decodes(BrowserAutomationActInputs.upload, { paths: Array.from({ length: 21 }, (_, i) => `/f${i}`) }),
    ).toBe(false)
  })

  it("caps timeoutMs at 50 000 ms on act inputs", () => {
    expect(BROWSER_AUTOMATION_MAX_TIMEOUT_MS).toBe(50_000)
    const input = { action: "click", target: ref }
    expect(decodes(BrowserAutomationActInput, { ...input, timeoutMs: 50_000 })).toBe(true)
    expect(decodes(BrowserAutomationActInput, { ...input, timeoutMs: 50_001 })).toBe(false)
    expect(decodes(BrowserAutomationActInputs.click, { target: ref, timeoutMs: 50_001 })).toBe(false)
    expect(decodes(BrowserAutomationActInput, { ...input, timeoutMs: 0 })).toBe(false)
  })
})

describe("BrowserAutomationTarget", () => {
  it("decodes a find target into the find variant", () => {
    const decoded = decode(BrowserAutomationTarget, { find: { by: "role", value: "button", name: "Save" } })
    expect(decoded).toEqual({ find: { by: "role", value: "button", name: "Save" } })
    expect("find" in decoded).toBe(true)
  })

  it("decodes ref, selector and point targets and rejects an unknown find kind", () => {
    expect(decode(BrowserAutomationTarget, ref)).toEqual(ref)
    expect(decode(BrowserAutomationTarget, { selector: "#id" })).toEqual({ selector: "#id" })
    expect(decode(BrowserAutomationTarget, point)).toEqual(point)
    expect(decodes(BrowserAutomationTarget, { find: { by: "css", value: "x" } })).toBe(false)
    expect(decodes(BrowserAutomationTarget, {})).toBe(false)
  })
})

describe("BrowserAutomationWaitForInput", () => {
  it("caps timeoutMs at 50 000 ms", () => {
    expect(decodes(BrowserAutomationWaitForInput, { text: "Done", timeoutMs: 50_000 })).toBe(true)
    expect(decodes(BrowserAutomationWaitForInput, { text: "Done", timeoutMs: 50_001 })).toBe(false)
  })

  it("needs a condition, and state needs a target", () => {
    expect(decodes(BrowserAutomationWaitForInput, {})).toBe(false)
    expect(decodes(BrowserAutomationWaitForInput, { state: "hidden" })).toBe(false)
    expect(decodes(BrowserAutomationWaitForInput, { target: ref, state: "hidden" })).toBe(true)
    expect(decodes(BrowserAutomationWaitForInput, { load: "networkidle" })).toBe(true)
    expect(decodes(BrowserAutomationWaitForInput, { url: "**/done" })).toBe(true)
    expect(decodes(BrowserAutomationWaitForInput, { fn: "window.ready === true" })).toBe(true)
  })
})

describe("other inputs", () => {
  it("decodes snapshot flags", () => {
    const flags = {
      interactive: true,
      compact: true,
      depth: 4,
      selector: "main",
      urls: true,
      delta: true,
      includeImage: true,
      save: true,
    }
    expect(decode(BrowserAutomationSnapshotFlags, flags)).toEqual(flags)
    expect(decode(BrowserAutomationSnapshotInput, { tabId: "tab-1", ...flags })).toEqual({ tabId: "tab-1", ...flags })
    expect(decodes(BrowserAutomationSnapshotFlags, { depth: 0 })).toBe(false)
  })

  it("checks navigate, open, query and resize rules", () => {
    expect(decodes(BrowserAutomationNavigateInput, { url: "https://example.com" })).toBe(true)
    expect(decodes(BrowserAutomationNavigateInput, { action: "back" })).toBe(true)
    expect(decodes(BrowserAutomationNavigateInput, { action: "goto" })).toBe(false)
    expect(decodes(BrowserAutomationNavigateInput, { action: "reload", url: "https://example.com" })).toBe(false)
    expect(decodes(BrowserAutomationNavigateInput, { url: "https://example.com", timeoutMs: 50_001 })).toBe(false)
    expect(decodes(BrowserAutomationOpenInput, { tabId: "tab-1", reuse: false })).toBe(false)
    expect(decodes(BrowserAutomationOpenInput, { url: "https://example.com", show: false })).toBe(true)
    expect(decodes(BrowserAutomationQuery, { what: "title" })).toBe(true)
    expect(decodes(BrowserAutomationQuery, { what: "text" })).toBe(false)
    expect(decodes(BrowserAutomationQuery, { what: "checked", target: ref })).toBe(true)
    expect(decodes(BrowserAutomationResizeInput, { mode: "preset", preset: "pixel-7", orientation: "landscape" })).toBe(true)
    expect(decodes(BrowserAutomationResizeInput, { mode: "freeform", width: 239, height: 600 })).toBe(false)
    expect(decodes(BrowserAutomationResizeInput, { mode: "fill", preset: "pixel-7" })).toBe(false)
  })

  it("decodes agent access settings and partial updates", () => {
    const settings = {
      enabled: true,
      projects: { overdeck: false },
      privateNetwork: "loopback",
      policy: { organization: "Acme", supportUrl: null, lockedAgentAccess: false, invalid: null },
    }
    expect(decode(BrowserAgentAccessSettings, settings)).toEqual(settings)
    expect(decodes(BrowserAgentAccessSettings, { ...settings, policy: null })).toBe(true)
    expect(decodes(BrowserAgentAccessSettings, { ...settings, privateNetwork: "lan" })).toBe(false)
    expect(decodes(BrowserAgentAccessUpdate, { projects: { overdeck: null } })).toBe(true)
  })

  it("lists every error code with its status", () => {
    expect(BROWSER_AGENT_ERROR_CODES).toHaveLength(38)
    // PAN-8213: a tab on a site of a vendor that one agent alone writes at.
    expect(BROWSER_AGENT_ERROR_STATUS.browser_vendor_owned).toBe(409)
    // PAN-7797: agents stay off a tab while a person signs in on it.
    expect(BROWSER_AGENT_ERROR_STATUS.browser_sign_in_pending).toBe(409)
    expect(BROWSER_AGENT_ERROR_STATUS.browser_native_unsupported).toBe(409)
    expect(BROWSER_AGENT_ERROR_STATUS.browser_timeout).toBe(408)
    // PAN-6048 (WI-18): agents are refused on extension pages and told when an extension is missing.
    expect(BROWSER_AGENT_ERROR_STATUS.extension_page).toBe(403)
    expect(BROWSER_AGENT_ERROR_STATUS.extension_not_found).toBe(404)
    expect(BROWSER_AGENT_ERROR_STATUS.browser_result_too_large).toBe(413)
    expect(decodes(BrowserAgentErrorCode, "browser_stale_ref")).toBe(true)
    expect(decodes(BrowserAgentErrorCode, "nope")).toBe(false)
  })
})

describe("resolveBrowserViewport", () => {
  it("maps each resize mode to P3's viewport setting", () => {
    const landscape = resolveBrowserViewport({ mode: "preset", preset: "iphone-se", orientation: "landscape" })
    expect(landscape).toEqual({ _tag: "Preset", presetId: "iphone-se", orientation: "landscape" })
    expect(fixedViewportSize(landscape)).toEqual({ width: 667, height: 375 })
    expect(resolveBrowserViewport({ mode: "preset", preset: "pixel-7" })).toEqual({ _tag: "Preset", presetId: "pixel-7", orientation: "portrait" })
    expect(resolveBrowserViewport({ mode: "fill" })).toEqual({ _tag: "Fill" })
    expect(resolveBrowserViewport({ mode: "freeform", width: 800, height: 600 })).toEqual({ _tag: "Freeform", width: 800, height: 600 })
  })
})

describe("provenance", () => {
  it.each([
    ["../browser-automation.ts", "packages/contracts/src/previewAutomation.ts"],
    ["../browser-viewport-presets.ts", "packages/shared/src/previewViewport.ts"],
  ])("%s carries the t3code header with the upstream path and a commit", (file, upstreamPath) => {
    const head = readFileSync(new URL(file, import.meta.url), "utf8").split("\n").slice(0, 10)
    expect(head).toContain("// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)")
    expect(head.some((line) => new RegExp(`^// upstream: ${upstreamPath} @ [0-9a-f]{7,40}$`).test(line))).toBe(true)
  })
})
