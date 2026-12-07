import { describe, expect, it } from "vitest"
import { Schema } from "effect"

import {
  BROWSER_CAPTURE_NAME_PATTERN,
  BROWSER_CAPTURE_FAILURE_CODES,
  BrowserCaptureList,
  BrowserRecordingRequest,
  BrowserRecordingStart,
  browserCaptureFailureCopy,
  browserCaptureFailureMessage,
} from "../browser-capture"
import { BrowserViewerOutput } from "../browser-stream"
import * as contracts from "../index"

// PAN-6052 (P16): capture names, recording bodies and the three new stream outputs.

const decodeOutput = Schema.decodeUnknownSync(BrowserViewerOutput)

const capture = {
  name: "browser-recording-localhost-5173-20261206T101500Z-0a1b2c3d.webm",
  kind: "recording",
  path: "/home/ada/.overdeck/browser/captures/browser-recording-localhost-5173-20261206T101500Z-0a1b2c3d.webm",
  mimeType: "video/webm",
  sizeBytes: 1024,
  createdAt: "2026-12-06T10:15:00.000Z",
  pageUrl: "http://localhost:5173/",
  truncated: false,
}

describe("BROWSER_CAPTURE_NAME_PATTERN", () => {
  it("accepts a capture name", () => {
    expect(BROWSER_CAPTURE_NAME_PATTERN.test("browser-screenshot-localhost-5173-20261206T101500Z-0a1b2c3d.png")).toBe(true)
    expect(BROWSER_CAPTURE_NAME_PATTERN.test(capture.name)).toBe(true)
  })

  it("rejects traversal, part files and upper case", () => {
    expect(BROWSER_CAPTURE_NAME_PATTERN.test("../x.png")).toBe(false)
    expect(BROWSER_CAPTURE_NAME_PATTERN.test(".recording-1.part")).toBe(false)
    expect(BROWSER_CAPTURE_NAME_PATTERN.test("browser-screenshot-Localhost-20261206T101500Z-0a1b2c3d.png")).toBe(false)
    expect(BROWSER_CAPTURE_NAME_PATTERN.test("browser-screenshot-page-20261206T101500Z-0a1b2c3d.PNG")).toBe(false)
  })
})

describe("BrowserViewerOutput (P16 outputs)", () => {
  it("decodes a recordingState with no recording and an ended capture", () => {
    const output = {
      type: "recordingState",
      recording: null,
      ended: { reason: "size_limit", capture, message: "Recording saved." },
    }
    expect(decodeOutput(output)).toEqual(output)
  })

  it("decodes a running recordingState and rejects a frame rate outside 30/60", () => {
    const running = {
      type: "recordingState",
      recording: {
        startedAt: "2026-12-06T10:15:00.000Z",
        endsAt: "2026-12-06T10:45:00.000Z",
        by: "user",
        frameRate: 60,
        showInput: true,
      },
      ended: null,
    }
    expect(decodeOutput(running)).toEqual(running)
    expect(() => decodeOutput({ ...running, recording: { ...running.recording, frameRate: 45 } })).toThrow()
  })

  it("decodes a documentPage with a file address, a null document and a documentNotice", () => {
    const page = {
      type: "documentPage",
      document: { address: "file:///home/ada/site/index.html", name: "index.html", shareable: true },
    }
    expect(decodeOutput(page)).toEqual(page)
    expect(decodeOutput({ type: "documentPage", document: null })).toEqual({ type: "documentPage", document: null })
    const notice = { type: "documentNotice", message: browserCaptureFailureCopy.document_expired }
    expect(decodeOutput(notice)).toEqual(notice)
  })
})

describe("BrowserRecordingStart", () => {
  const decodeStart = Schema.decodeUnknownSync(BrowserRecordingStart)

  it("requires keyStyle", () => {
    expect(() => decodeStart({ action: "start" })).toThrow()
    expect(decodeStart({ action: "start", keyStyle: "mac" })).toEqual({ action: "start", keyStyle: "mac" })
  })

  it("is one of the two recording request bodies", () => {
    const decodeRequest = Schema.decodeUnknownSync(BrowserRecordingRequest)
    expect(decodeRequest({ action: "stop" })).toEqual({ action: "stop" })
    expect(() => decodeRequest({ action: "pause" })).toThrow()
  })
})

describe("capture list and failure copy", () => {
  it("decodes a capture list", () => {
    const list = { captures: [capture], count: 1, totalBytes: 1024, directory: "/home/ada/.overdeck/browser/captures" }
    expect(Schema.decodeUnknownSync(BrowserCaptureList)(list)).toEqual(list)
  })

  it("has a message for every code and fills its variables", () => {
    for (const code of BROWSER_CAPTURE_FAILURE_CODES) expect(browserCaptureFailureCopy[code].length).toBeGreaterThan(0)
    expect(browserCaptureFailureMessage("capture_failed", { reason: "target closed" })).toBe(
      "The screenshot failed: target closed.",
    )
    expect(browserCaptureFailureMessage("recording_busy", { title: "Docs" })).toBe(
      "Another tab is being recorded: Docs. Stop that recording first.",
    )
    expect(browserCaptureFailureMessage("recording_busy", { title: "a $& b $' c" })).toBe(
      "Another tab is being recorded: a $& b $' c. Stop that recording first.",
    )
  })

  it("is exported from the package index", () => {
    expect(contracts.BROWSER_DOCUMENT_HOST_SUFFIX).toBe(".doc.overdeck.invalid")
    expect(contracts.BROWSER_DOCUMENT_EXTENSIONS).toEqual([".html", ".htm", ".pdf", ".svg"])
  })
})
