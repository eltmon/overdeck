import { describe, expect, it } from "vitest"
import { Option, Schema } from "effect"

import {
  BROWSER_DEVTOOLS_CLOSE,
  BROWSER_DEVTOOLS_MAX_PER_TAB,
  BrowserDevToolsErrorReason,
  BrowserDevToolsOpenResult,
  BrowserStreamInput,
} from "../index"

// PAN-6049 (P13): docked DevTools contract.

describe("browser DevTools contract", () => {
  it("decodes the inspect context action", () => {
    const decoded = Schema.decodeUnknownOption(BrowserStreamInput)({
      type: "contextAction",
      menuId: "m",
      action: "inspect",
    })
    expect(Option.isSome(decoded)).toBe(true)
  })

  it("exports the close codes and the per-tab limit", () => {
    expect(BROWSER_DEVTOOLS_CLOSE).toEqual({
      revoked: 4401,
      tabGone: 4404,
      limit: 4409,
      pageReplaced: 4410,
      unsupported: 4501,
    })
    expect(BROWSER_DEVTOOLS_MAX_PER_TAB).toBe(4)
  })

  it("decodes an open result and refuses an unknown error reason", () => {
    const open = {
      revision: "971a7443",
      frontendPath: "/api/browser/devtools/971a7443/devtools_app.html",
      socketPath: "/ws/browser-devtools?tabId=AbC-123",
    }
    expect(Option.isSome(Schema.decodeUnknownOption(BrowserDevToolsOpenResult)(open))).toBe(true)
    expect(Option.isSome(Schema.decodeUnknownOption(BrowserDevToolsErrorReason)("devtools_limit"))).toBe(true)
    expect(Option.isNone(Schema.decodeUnknownOption(BrowserDevToolsErrorReason)("nope"))).toBe(true)
  })
})
