import { describe, expect, it } from "vitest"
import { Option, Schema } from "effect"
import {
  BROWSER_EXTENSION_SURFACE_CLOSE,
  BrowserExtensionFailure,
  BrowserExtensionId,
  browserExtensionFailureCopy,
  isChromeWebStoreUrl,
  parseChromeWebStoreExtensionInput,
} from "../browser-extension"
import { BrowserStreamInput, BrowserViewerOutput } from "../browser-stream"
import * as contracts from "../index"

const ID = "cjpalhdlnbpafiamejdnhcphjbkeiagm"
const OTHER_ID = "nngceckbapebfimnlniiiahkandclblb"

const decodeInput = Schema.decodeUnknownOption(BrowserStreamInput)
const decodeOutput = Schema.decodeUnknownOption(BrowserViewerOutput)

describe("BrowserExtensionId", () => {
  it("accepts 32 letters a–p and refuses anything else", () => {
    const decode = Schema.decodeUnknownOption(BrowserExtensionId)
    expect(Option.isSome(decode(ID))).toBe(true)
    expect(Option.isNone(decode(ID.toUpperCase()))).toBe(true)
    expect(Option.isNone(decode(`${ID}a`))).toBe(true)
    expect(Option.isNone(decode("qjpalhdlnbpafiamejdnhcphjbkeiagm"))).toBe(true)
  })
})

describe("parseChromeWebStoreExtensionInput", () => {
  it("reads the id from a current Web Store detail URL", () => {
    expect(parseChromeWebStoreExtensionInput(`https://chromewebstore.google.com/detail/ublock-origin/${ID}`)).toBe(ID)
    expect(parseChromeWebStoreExtensionInput(`https://chromewebstore.google.com/detail/${ID}?hl=en`)).toBe(ID)
    expect(parseChromeWebStoreExtensionInput(`chromewebstore.google.com/detail/x/${ID}`)).toBe(ID)
  })

  it("reads the id from a legacy chrome.google.com/webstore/detail URL", () => {
    expect(parseChromeWebStoreExtensionInput(`https://chrome.google.com/webstore/detail/ublock-origin/${ID}`)).toBe(ID)
  })

  it("accepts a bare id, trimmed and lowercased", () => {
    expect(parseChromeWebStoreExtensionInput(ID)).toBe(ID)
    expect(parseChromeWebStoreExtensionInput(`  ${ID.toUpperCase()}\n`)).toBe(ID)
  })

  it("refuses look-alike hosts, other schemes, ports, credentials and non-detail pages", () => {
    for (const input of [
      `https://chromewebstore.google.com.evil.test/detail/x/${ID}`,
      `https://evil.test/chromewebstore.google.com/detail/x/${ID}`,
      `http://chromewebstore.google.com/detail/x/${ID}`,
      `https://chromewebstore.google.com:8443/detail/x/${ID}`,
      `https://user@chromewebstore.google.com/detail/x/${ID}`,
      `https://chromewebstore.google.com/category/extensions/${ID}`,
      "https://chromewebstore.google.com/detail/x/not-an-id",
      "not a link",
      "",
    ]) {
      expect(parseChromeWebStoreExtensionInput(input), input).toBeNull()
    }
  })
})

describe("isChromeWebStoreUrl", () => {
  it("matches the exact store origin only", () => {
    expect(isChromeWebStoreUrl("https://chromewebstore.google.com/detail/x")).toBe(true)
    expect(isChromeWebStoreUrl("https://chromewebstore.google.com.evil.test/")).toBe(false)
    expect(isChromeWebStoreUrl("https://chrome.google.com/webstore/detail/x")).toBe(false)
    expect(isChromeWebStoreUrl("not a url")).toBe(false)
  })
})

describe("browserExtensionFailureCopy", () => {
  it("returns non-empty text for every failure code", () => {
    for (const code of BrowserExtensionFailure.literals) {
      expect(browserExtensionFailureCopy(code).length, code).toBeGreaterThan(0)
    }
  })

  it("says Manifest V2 is unsupported", () => {
    expect(browserExtensionFailureCopy("mv2_unsupported")).toContain("Overdeck supports Manifest V3 extensions only")
  })

  it("puts the engine error inside the engine sentence and appends other details", () => {
    expect(browserExtensionFailureCopy("engine_unsupported", "refused")).toBe(
      "This browser engine cannot load extensions: refused. Set browser.engine: bundled to use extensions.",
    )
    expect(browserExtensionFailureCopy("load_failed", "Manifest file is missing.")).toBe(
      "Chromium could not load the extension. Manifest file is missing.",
    )
  })
})

describe("extension stream inputs", () => {
  it("decodes every extension input", () => {
    for (const input of [
      { type: "extensionAction", extensionId: ID },
      { type: "extensionSidePanel", extensionId: ID, open: true },
      { type: "extensionOptions", extensionId: ID },
      { type: "extensionPin", extensionId: ID, pinned: false },
      { type: "extensionMenuAction", menuId: "menu-1", extensionId: ID, itemId: "save" },
      { type: "extensionCommand", extensionId: ID, command: "toggle-feature" },
      { type: "extensionPromptAnswer", requestId: "req-1", allow: true },
      { type: "extensionNotificationClick", extensionId: ID, notificationId: "n1" },
    ]) {
      expect(Option.getOrNull(decodeInput(input)), input.type).toEqual(input)
    }
  })

  it("refuses an extensionAction whose id is not 32 letters a–p", () => {
    for (const extensionId of ["abc", ID.toUpperCase(), `${ID}z`, "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"]) {
      expect(Option.isNone(decodeInput({ type: "extensionAction", extensionId })), extensionId).toBe(true)
    }
  })

  it("refuses over-long and empty tokens", () => {
    expect(Option.isNone(decodeInput({ type: "extensionCommand", extensionId: ID, command: "x".repeat(257) }))).toBe(true)
    expect(Option.isNone(decodeInput({ type: "extensionPromptAnswer", requestId: "", allow: true }))).toBe(true)
  })
})

describe("extension stream outputs", () => {
  it("decodes the toolbar, prompts, notices and notifications", () => {
    for (const output of [
      {
        type: "extensionToolbar",
        items: [
          {
            extensionId: ID,
            name: "uBlock Origin",
            iconUrl: null,
            title: "uBlock Origin",
            badgeText: "3",
            badgeColor: "#666666",
            enabled: true,
            hasPopup: true,
            pinned: true,
            sidePanel: false,
            options: true,
            commands: [{ name: "_execute_action", shortcut: null, description: "" }],
          },
        ],
        state: "loaded",
        message: null,
      },
      {
        type: "extensionPrompt",
        requestId: "req-1",
        kind: "permissions",
        extensionId: ID,
        name: "Example",
        warnings: ["Read your browsing history"],
        hostAccess: ["https://example.com/*"],
      },
      { type: "extensionPromptClosed", requestId: "req-1" },
      { type: "extensionNotice", extensionId: ID, name: "Example", text: "No identity." },
      { type: "extensionNotification", extensionId: ID, name: "Example", notificationId: "n1", title: "T", message: "M" },
    ]) {
      expect(Option.getOrNull(decodeOutput(output)), output.type).toEqual(output)
    }
  })

  it("decodes both shapes of extensionSurface", () => {
    const open = {
      type: "extensionSurface",
      surfaceId: "s1",
      kind: "popup",
      extensionId: ID,
      name: "Example",
      anchorExtensionId: ID,
      width: 320,
      height: 480,
    }
    const closed = { type: "extensionSurface", surfaceId: "s1", closed: true, reason: "dismissed" }
    expect(Option.getOrNull(decodeOutput(open))).toEqual(open)
    expect(Option.getOrNull(decodeOutput(closed))).toEqual(closed)
  })

  it("decodes both shapes of extensionStoreOffer", () => {
    const offer = { type: "extensionStoreOffer", extensionId: OTHER_ID, installed: false }
    const cleared = { type: "extensionStoreOffer", extensionId: null }
    expect(Option.getOrNull(decodeOutput(offer))).toEqual(offer)
    expect(Option.getOrNull(decodeOutput(cleared))).toEqual(cleared)
  })

  it("decodes a context menu with and without extension items", () => {
    const base = {
      type: "contextMenu",
      id: "menu-1",
      x: 10,
      y: 20,
      linkUrl: null,
      imageUrl: null,
      selectionText: "",
      editable: false,
    }
    const withItems = {
      ...base,
      extensionItems: [
        {
          extensionId: ID,
          itemId: "save",
          title: "Save to Example",
          type: "normal",
          checked: false,
          enabled: true,
          parentId: null,
        },
      ],
    }
    expect(Option.getOrNull(decodeOutput(base))).toEqual(base)
    expect(Option.getOrNull(decodeOutput(withItems))).toEqual(withItems)
  })
})

describe("barrel", () => {
  it("exports the extension contracts from the package index", () => {
    expect(contracts.parseChromeWebStoreExtensionInput).toBe(parseChromeWebStoreExtensionInput)
    expect(contracts.BROWSER_EXTENSION_SURFACE_CLOSE).toEqual({ revoked: 4401, notController: 4403, gone: 4404 })
    expect(BROWSER_EXTENSION_SURFACE_CLOSE.gone).toBe(4404)
  })
})
