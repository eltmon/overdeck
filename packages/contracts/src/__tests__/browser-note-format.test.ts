import { describe, expect, it } from "vitest"

import { formatBrowserNotesAsMarkdown as fromPackage } from "../index"
import type { BrowserElementContext, BrowserGrabPage, BrowserNote } from "../browser-design"
import {
  formatBrowserNotesAsMarkdown,
  formatGrabPayloadsForClipboard,
  formatSingleGrabPayloadAsText,
  formatStackFrameLocation,
} from "../browser-note-format"

// PAN-6040: Orca's grab text and notes markdown, ported onto Overdeck's note shapes.

const PAGE: BrowserGrabPage = {
  sanitizedUrl: "https://shop.example/cart?step=2",
  title: "Cart",
  viewportWidth: 1280,
  viewportHeight: 800,
  scrollX: 0,
  scrollY: 0,
  devicePixelRatio: 1,
  capturedAt: "2026-12-05T21:00:00.000Z",
}

const context = (overrides: Partial<BrowserElementContext> = {}): BrowserElementContext => ({
  tagName: "button",
  selector: "#checkout",
  elementPath: "main > button",
  textSnippet: "Checkout",
  htmlSnippet: '<button id="checkout">Checkout</button>',
  attributes: { id: "checkout" },
  accessibility: { role: "button", accessibleName: "Checkout", ariaLabel: null, ariaLabelledBy: null },
  rectViewport: { x: 10.4, y: 20.6, width: 120.2, height: 32 },
  rectPage: { x: 10.4, y: 20.6, width: 120.2, height: 32 },
  computedStyles: {
    display: "block",
    position: "static",
    width: "120px",
    height: "32px",
    margin: "0px",
    padding: "4px",
    color: "rgb(0, 0, 0)",
    backgroundColor: "rgba(0, 0, 0, 0)",
    border: "0px none",
    borderRadius: "4px",
    fontFamily: "system-ui",
    fontSize: "14px",
    fontWeight: "400",
    lineHeight: "20px",
    textAlign: "center",
    zIndex: "auto",
  },
  nearbyText: ["Total $12"],
  ancestorPath: ["body", "main"],
  componentName: null,
  source: null,
  stack: [],
  ...overrides,
})

const note = (overrides: Partial<BrowserNote> = {}): BrowserNote => ({
  id: "note-1",
  tabId: "tab-1",
  kind: "elements",
  page: PAGE,
  comment: "Make the button wider.",
  intent: "change",
  priority: "suggestion",
  elements: [{ label: "button#checkout", context: context() }],
  regions: [],
  styleChanges: [],
  screenshot: null,
  screenshotFailed: false,
  images: [],
  createdAt: "2026-12-05T21:00:00.000Z",
  ...overrides,
})

describe("formatSingleGrabPayloadAsText", () => {
  it("starts with the page URL and lists the element", () => {
    const text = formatSingleGrabPayloadAsText({ page: PAGE, target: context() })
    expect(text.startsWith("Attached browser context from https://shop.example/cart?step=2\n")).toBe(true)
    expect(text).toContain('Accessible name: "Checkout"')
    expect(text).toContain("Selector: #checkout")
    expect(text).toContain("Dimensions: 120x32")
    expect(text).toContain("Nearby context:\n- Total $12")
    expect(text).toContain("Ancestor path: body > main")
    expect(text).not.toContain("background:")
  })

  it("falls back to the page-world component and source frame", () => {
    const target = context({
      componentName: "CheckoutButton",
      source: { functionName: "CheckoutButton", fileName: "src/Cart.tsx", lineNumber: 12, columnNumber: 5 },
    })
    const text = formatSingleGrabPayloadAsText({ page: PAGE, target })
    expect(text).toContain("React: CheckoutButton")
    expect(text).toContain("Source: src/Cart.tsx:12:5")
  })

  it("prefers the fiber walk's components and source file", () => {
    const target = context({
      reactComponents: "<CheckoutButton> <Cart>",
      sourceFile: "src/Cart.tsx:12:5",
      componentName: "Other",
    })
    const text = formatSingleGrabPayloadAsText({ page: PAGE, target })
    expect(text).toContain("React: <CheckoutButton> <Cart>")
    expect(text).not.toContain("Other")
  })
})

describe("formatGrabPayloadsForClipboard", () => {
  it("returns an empty string for no payloads and the single format for one", () => {
    expect(formatGrabPayloadsForClipboard([])).toBe("")
    const one = { page: PAGE, target: context() }
    expect(formatGrabPayloadsForClipboard([one])).toBe(formatSingleGrabPayloadAsText(one))
  })

  it("numbers several elements", () => {
    const text = formatGrabPayloadsForClipboard([
      { page: PAGE, target: context() },
      { page: PAGE, target: context({ tagName: "div", accessibility: { role: null, accessibleName: null, ariaLabel: null, ariaLabelledBy: null }, textSnippet: "Summary" }) },
    ])
    expect(text.split("\n")[0]).toBe("Attached browser context (2 elements) from https://shop.example/cart?step=2")
    expect(text).toContain('[1] <button> "Checkout"')
    expect(text).toContain('[2] <div> "Summary"')
  })
})

describe("formatBrowserNotesAsMarkdown", () => {
  it("returns an empty string for no notes", () => {
    expect(formatBrowserNotesAsMarkdown([])).toBe("")
    expect(fromPackage).toBe(formatBrowserNotesAsMarkdown)
  })

  it("renders one element note with Orca's headings", () => {
    const text = formatBrowserNotesAsMarkdown([note()])
    expect(text.split("\n").slice(0, 3)).toEqual([
      "## Design Feedback: /cart?step=2",
      "",
      "**URL:** https://shop.example/cart?step=2",
    ])
    expect(text).toContain('### 1. button "Checkout"')
    expect(text).toContain("**Intent:** change")
    expect(text).toContain("**Priority:** suggestion")
    expect(text).toContain("**Selector:** `#checkout`")
    expect(text).toContain("**Feedback:** Make the button wider.")
  })

  it("renders a two-element note as a numbered Elements list", () => {
    const text = formatBrowserNotesAsMarkdown([
      note({
        elements: [
          { label: "button#checkout", context: context() },
          { label: "div.summary", context: context({ tagName: "div", selector: ".summary", accessibility: { role: null, accessibleName: null, ariaLabel: null, ariaLabelledBy: null }, textSnippet: "Summary" }) },
        ],
      }),
    ])
    expect(text).toContain("### 1. 2 selected elements")
    expect(text).toContain("**Elements:**")
    expect(text).toContain('- **[1]** button "Checkout" — Selector: `#checkout` | Text: "Checkout"')
    expect(text).toContain('- **[2]** div "Summary" — Selector: `.summary` | Text: "Summary"')
  })

  it("groups notes on two pages per page", () => {
    const other = { ...PAGE, sanitizedUrl: "https://shop.example/second" }
    const text = formatBrowserNotesAsMarkdown([
      note(),
      note({ id: "note-2", page: other, comment: "Second page." }),
      note({ id: "note-3", comment: "Back on the cart." }),
    ])
    const lines = text.split("\n")
    expect(lines[0]).toBe("## Design Feedback across pages")
    const cart = lines.indexOf("## Design Feedback: /cart?step=2")
    const second = lines.indexOf("## Design Feedback: /second")
    expect(cart).toBeGreaterThan(0)
    expect(second).toBeGreaterThan(cart)
    const third = lines.findIndex((line) => line.startsWith("### 3."))
    expect(third).toBeGreaterThan(cart)
    expect(third).toBeLessThan(second)
  })

  it("adds page details only when asked", () => {
    expect(formatBrowserNotesAsMarkdown([note()])).not.toContain("Computed styles")
    expect(formatBrowserNotesAsMarkdown([note()], { includePageDetails: false })).not.toContain(
      "Computed styles",
    )
    const detailed = formatBrowserNotesAsMarkdown([note()], { includePageDetails: true })
    expect(detailed).toContain("**Browser tab id:** tab-1")
    expect(detailed).toContain("**Viewport:** 1280x800")
    expect(detailed).toContain("**Computed styles:**\n- display: block")
    expect(detailed).toContain("**Bounds:** x=10, y=21, 120x32")
  })

  it("renders style changes in t3code's wording", () => {
    const text = formatBrowserNotesAsMarkdown([
      note({
        styleChanges: [
          { selector: "#checkout", property: "margin", previousValue: "0px", value: "12px" },
          { selector: null, property: "color", previousValue: "", value: "red" },
        ],
      }),
    ])
    expect(text).toContain("**Style changes:**")
    expect(text).toContain("- margin: 0px → 12px (`#checkout`)")
    expect(text).toContain("- color: (unset) → red")
  })

  it("lists the screenshot and image paths", () => {
    const text = formatBrowserNotesAsMarkdown([
      note({
        screenshot: { path: "/n/tab-1/note-1.png", width: 10, height: 10, bytes: 100 },
        images: [{ id: "img-1", path: "/n/tab-1/images/img-1.png", name: "a.png", mimeType: "image/png" }],
      }),
    ])
    expect(text).toContain("**Screenshot:** `/n/tab-1/note-1.png`")
    expect(text).toContain("**Images (open these files):**\n- `/n/tab-1/images/img-1.png`")
  })

  it("heads a region note and a markup note", () => {
    const region = formatBrowserNotesAsMarkdown([
      note({ kind: "region", elements: [], regions: [{ x: 1, y: 2, width: 30, height: 40 }] }),
    ])
    expect(region).toContain("### 1. 1 region")
    expect(region).toContain("**Regions:**\n- x=1, y=2, 30x40")
    const markup = formatBrowserNotesAsMarkdown([note({ kind: "markup", elements: [] })])
    expect(markup).toContain("### 1. Markup")
  })
})

describe("formatStackFrameLocation", () => {
  it("formats file:line:col and returns null without a file", () => {
    expect(formatStackFrameLocation(null)).toBeNull()
    expect(formatStackFrameLocation({ functionName: "f", fileName: null, lineNumber: 1, columnNumber: 1 })).toBeNull()
    expect(formatStackFrameLocation({ functionName: null, fileName: "a.tsx", lineNumber: 3, columnNumber: null })).toBe("a.tsx:3")
  })
})
