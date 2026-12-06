import { describe, expect, it } from "vitest"
import { Option, Schema } from "effect"

import { BROWSER_DESIGN_LIMITS as LIMITS_FROM_PACKAGE } from "../index"
import {
  BROWSER_DESIGN_LIMITS,
  BrowserDesignStyleProperty,
  BrowserNote,
  BrowserNoteCreate,
} from "../browser-design"
import { BrowserStreamInput, BrowserViewerOutput } from "../browser-stream"

// PAN-6040: the Design Mode members of the `/ws/browser` unions and the note REST shapes.

const decodeInput = Schema.decodeUnknownOption(BrowserStreamInput)
const encodeOutput = Schema.encodeUnknownSync(BrowserViewerOutput)
const decodeOutput = Schema.decodeUnknownSync(BrowserViewerOutput)
const decodeOutputOption = Schema.decodeUnknownOption(BrowserViewerOutput)
const decodeNoteCreate = Schema.decodeUnknownOption(BrowserNoteCreate)
const decodeNote = Schema.decodeUnknownOption(BrowserNote)

const THEME = { ring: "#2563eb", ringForeground: "#ffffff", labelFont: "Geist Mono, monospace" }
const RECT = { x: 10, y: 20.5, width: 120, height: 32 }
const TARGET = { id: "el_ab12_1", label: "button#checkout.btn", rect: RECT }
const ids = (n: number) => Array.from({ length: n }, (_, i) => `el_ab12_${i + 1}`)

const STYLE_SEED = Object.fromEntries(
  BrowserDesignStyleProperty.literals.map((property) => [property, "0px"]),
)

const VALID_INPUTS: ReadonlyArray<Record<string, unknown>> = [
  { type: "designStart", tool: "select", theme: THEME },
  { type: "designStart", tool: "draw", theme: THEME },
  { type: "designStop" },
  { type: "designTool", tool: "grab" },
  { type: "designTheme", theme: THEME },
  { type: "designNav", direction: "parent" },
  { type: "designNav", direction: "next" },
  { type: "designClear" },
  { type: "designDeselect", id: "rg_ab12_3" },
  { type: "designStyle", property: "margin", value: "12px" },
  { type: "designStyle", property: "font-family", value: null },
  { type: "designStyleReset" },
  { type: "designGrab", ids: ["el_ab12_1"] },
  { type: "designGrab", ids: ids(BROWSER_DESIGN_LIMITS.maxSelectedElements) },
]

const INVALID_INPUTS: ReadonlyArray<[string, unknown]> = [
  ["designGrab with 33 ids", { type: "designGrab", ids: ids(33) }],
  ["designGrab with no ids", { type: "designGrab", ids: [] }],
  ["designStyle with property 'float'", { type: "designStyle", property: "float", value: "left" }],
  ["designStyle value over 200 chars", { type: "designStyle", property: "color", value: "x".repeat(201) }],
  ["designStart with an unknown tool", { type: "designStart", tool: "lasso", theme: THEME }],
  ["designStart without a theme", { type: "designStart", tool: "select" }],
  ["designTheme ring over 64 chars", { type: "designTheme", theme: { ...THEME, ring: "x".repeat(65) } }],
  ["designNav with an unknown direction", { type: "designNav", direction: "up" }],
  ["designDeselect with an empty id", { type: "designDeselect", id: "" }],
]

const STATE = {
  type: "designState",
  active: true,
  tool: "select",
  documentId: "doc-1",
  hover: TARGET,
  selection: [TARGET, { ...TARGET, id: "el_ab12_2", label: "div.summary" }],
  region: null,
  regions: [{ id: "rg_ab12_1", rect: RECT }],
  held: null,
  anchors: [
    { noteId: "note-1", rect: RECT },
    { noteId: "note-2", rect: null },
  ],
  styleChanges: [{ property: "margin", previousValue: "0px", value: "12px" }],
  styleSeed: STYLE_SEED,
  unsupported: null,
  ended: null,
}

const OUTPUT_FIXTURES: ReadonlyArray<Record<string, unknown>> = [
  STATE,
  {
    ...STATE,
    active: false,
    hover: null,
    selection: [],
    regions: [],
    anchors: [],
    styleChanges: [],
    styleSeed: null,
    unsupported: { reason: "pdf", message: "Design Mode doesn't work on PDFs." },
  },
  {
    ...STATE,
    active: false,
    tool: "grab",
    region: RECT,
    held: TARGET,
    ended: { reason: "control-lost-agent", message: "Design Mode ended: an agent took control of this tab." },
  },
  {
    type: "designGrab",
    ids: ["el_ab12_1"],
    label: "button#checkout.btn",
    text: "Attached browser context from https://example.com/",
  },
  { type: "designMenu", id: "el_ab12_1", label: "button#checkout.btn", x: 40, y: 80.5 },
  { type: "designPicked", id: "el_ab12_1", label: "button#checkout.btn" },
]

const NOTE_CREATE = {
  comment: "Make the button wider.",
  intent: "change",
  priority: "suggestion",
  selection: ["el_ab12_1"],
  regionIds: [],
  imageIds: [],
}

const CONTEXT = {
  tagName: "button",
  selector: "#checkout",
  elementPath: "main > button",
  textSnippet: "Checkout",
  htmlSnippet: "<button id=\"checkout\">Checkout</button>",
  attributes: { id: "checkout" },
  accessibility: { role: "button", accessibleName: "Checkout", ariaLabel: null, ariaLabelledBy: null },
  rectViewport: RECT,
  rectPage: RECT,
  computedStyles: {
    display: "block",
    position: "static",
    width: "120px",
    height: "32px",
    margin: "0px",
    padding: "4px",
    color: "rgb(0, 0, 0)",
    backgroundColor: "rgb(255, 255, 255)",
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
  ancestorPath: ["main", "body"],
  componentName: "CheckoutButton",
  source: { functionName: "CheckoutButton", fileName: "src/Checkout.tsx", lineNumber: 12, columnNumber: 3 },
  stack: [],
}

const NOTE = {
  id: "note-1",
  tabId: "tab-1",
  kind: "elements",
  page: {
    sanitizedUrl: "https://example.com/",
    title: "Example",
    viewportWidth: 1280,
    viewportHeight: 800,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    capturedAt: "2026-12-05T21:00:00.000Z",
  },
  comment: "Make the button wider.",
  intent: "fix",
  priority: "blocking",
  elements: [{ label: "button#checkout", context: CONTEXT }],
  regions: [],
  styleChanges: [{ selector: "#checkout", property: "margin", previousValue: "", value: "12px" }],
  screenshot: { path: "/home/u/.overdeck/browser/notes/tab-1/note-1.png", width: 160, height: 72, bytes: 2048 },
  screenshotFailed: false,
  images: [],
  createdAt: "2026-12-05T21:00:00.000Z",
}

describe("Design Mode stream inputs", () => {
  it("are exported from the package index", () => {
    expect(LIMITS_FROM_PACKAGE).toBe(BROWSER_DESIGN_LIMITS)
  })

  it.each(VALID_INPUTS.map((input) => [input.type as string, input] as const))(
    "decodes a valid %s",
    (_type, input) => {
      expect(Option.getOrNull(decodeInput(input))).toEqual(input)
    },
  )

  it.each(INVALID_INPUTS)("rejects %s", (_name, input) => {
    expect(Option.isNone(decodeInput(input))).toBe(true)
  })
})

describe("Design Mode viewer outputs", () => {
  it.each(OUTPUT_FIXTURES.map((output, index) => [`${output.type as string} #${index}`, output] as const))(
    "encodes and decodes %s unchanged",
    (_name, output) => {
      const encoded = encodeOutput(output)
      expect(decodeOutput(JSON.parse(JSON.stringify(encoded)))).toEqual(output)
    },
  )

  it("rejects a designState with 201 anchors", () => {
    const anchors = Array.from({ length: BROWSER_DESIGN_LIMITS.maxAnchors + 1 }, (_, i) => ({
      noteId: `note-${i}`,
      rect: null,
    }))
    expect(Option.isNone(decodeOutputOption({ ...STATE, anchors }))).toBe(true)
  })

  it("rejects a designState with 33 selected elements", () => {
    const selection = ids(33).map((id) => ({ ...TARGET, id }))
    expect(Option.isNone(decodeOutputOption({ ...STATE, selection }))).toBe(true)
  })

  it("rejects designGrab text over 64 KiB", () => {
    const output = { type: "designGrab", ids: ["el_ab12_1"], label: "a", text: "x".repeat(64 * 1024 + 1) }
    expect(Option.isNone(decodeOutputOption(output))).toBe(true)
  })

  it("rejects a label over 80 chars", () => {
    expect(
      Option.isNone(decodeOutputOption({ type: "designPicked", id: "el_ab12_1", label: "x".repeat(81) })),
    ).toBe(true)
  })
})

describe("note shapes", () => {
  it("decodes a valid BrowserNoteCreate", () => {
    expect(Option.getOrNull(decodeNoteCreate(NOTE_CREATE))).toEqual(NOTE_CREATE)
  })

  it("accepts a 2000-character comment and rejects a 2001-character one", () => {
    const max = BROWSER_DESIGN_LIMITS.commentMaxLength
    expect(Option.isSome(decodeNoteCreate({ ...NOTE_CREATE, comment: "x".repeat(max) }))).toBe(true)
    expect(Option.isNone(decodeNoteCreate({ ...NOTE_CREATE, comment: "x".repeat(max + 1) }))).toBe(true)
  })

  it("rejects a BrowserNoteCreate with an unknown intent or 9 images", () => {
    expect(Option.isNone(decodeNoteCreate({ ...NOTE_CREATE, intent: "praise" }))).toBe(true)
    expect(Option.isNone(decodeNoteCreate({ ...NOTE_CREATE, imageIds: ids(9) }))).toBe(true)
  })

  it("decodes a full BrowserNote", () => {
    expect(Option.getOrNull(decodeNote(NOTE))).toEqual(NOTE)
  })

  it("rejects a BrowserNote whose element context has 11 nearby texts", () => {
    const element = { label: "button", context: { ...CONTEXT, nearbyText: ids(11) } }
    expect(Option.isNone(decodeNote({ ...NOTE, elements: [element] }))).toBe(true)
  })
})
