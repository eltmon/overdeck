import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { UiCommand, UiOpenResolution, projectDeckKey, refNoticeText, uiOpenSummary } from "../ui-commands"

describe("UiCommand", () => {
  const decode = Schema.decodeUnknownSync(UiCommand)

  it("decodes an open-path command", () => {
    const command = {
      id: "cmd-1",
      type: "open-path",
      resolution: { projectKey: "overdeck", deckKey: "overdeck", rootId: "project:overdeck", relPath: "", kind: "dir" },
    }
    expect(decode(command)).toEqual(command)
  })

  it("decodes a reveal-browser-tab command for each owner kind", () => {
    for (const owner of [
      { kind: "conversation", name: "conv-browser" },
      { kind: "issue", issueId: "PAN-6042" },
      { kind: "floating" },
    ]) {
      const command = { id: "cmd-2", type: "reveal-browser-tab", tabId: "tab-1", owner, deckKey: null, label: "PAN-6042 · work" }
      expect(decode(command)).toEqual(command)
    }
  })

  it("rejects an unknown type and a reveal without a tab id", () => {
    expect(() => decode({ id: "cmd-3", type: "focus" })).toThrow()
    expect(() =>
      decode({ id: "cmd-4", type: "reveal-browser-tab", owner: { kind: "floating" }, deckKey: "x", label: "y" }),
    ).toThrow()
  })
})

describe("projectDeckKey", () => {
  it("returns the name when the project has one", () => {
    expect(projectDeckKey({ key: "od-registry", name: "overdeck" })).toBe("overdeck")
  })

  it("falls back to the key when there is no name", () => {
    expect(projectDeckKey({ key: "demo" })).toBe("demo")
  })

  it("falls back to the key when the name is null", () => {
    expect(projectDeckKey({ key: "demo", name: null })).toBe("demo")
  })
})

describe("uiOpenSummary", () => {
  it("names the file when relPath is non-empty", () => {
    expect(
      uiOpenSummary({ deckKey: "overdeck", rootId: "project:od-registry", relPath: "features/mission-control.mdx" }),
    ).toBe("Opened features/mission-control.mdx in overdeck")
  })

  it("names the issue workspace when relPath is empty and rootId is an issue root", () => {
    expect(uiOpenSummary({ deckKey: "overdeck", rootId: "issue:PAN-5295", relPath: "" })).toBe(
      "Opened the PAN-5295 workspace in overdeck",
    )
  })

  it("names the root folder when relPath is empty and rootId is not an issue root", () => {
    expect(uiOpenSummary({ deckKey: "overdeck", rootId: "project:od-registry", relPath: "" })).toBe(
      "Opened root folder in overdeck",
    )
  })
})

describe("UiOpenResolution refNotice (PAN-6657)", () => {
  const decode = Schema.decodeUnknownSync(UiOpenResolution)
  const base = { projectKey: "overdeck", deckKey: "overdeck", rootId: "project:overdeck", relPath: "src/a.ts", kind: "file" }

  it("decodes a resolution with and without a ref notice", () => {
    expect(decode(base)).toEqual(base)
    const withNotice = { ...base, refNotice: { linkRef: "main", localCommit: "a".repeat(40), state: "changed" } }
    expect(decode(withNotice)).toEqual(withNotice)
    expect(() => decode({ ...base, refNotice: { linkRef: "main", localCommit: "x", state: "stale" } })).toThrow()
  })

  it("decodes a ref notice with and without linkCommit (PAN-6706)", () => {
    const withLinkCommit = {
      ...base,
      refNotice: { linkRef: "main", localCommit: "a".repeat(40), state: "changed", linkCommit: "b".repeat(40) },
    }
    expect(decode(withLinkCommit)).toEqual(withLinkCommit)
    const withoutLinkCommit = { ...base, refNotice: { linkRef: "x", localCommit: "a".repeat(40), state: "missing" } }
    expect(decode(withoutLinkCommit)).toEqual(withoutLinkCommit)
    expect(decode(withoutLinkCommit).refNotice).not.toHaveProperty("linkCommit")
  })
})

describe("refNoticeText", () => {
  const local = "0123456789abcdef0123456789abcdef01234567"
  const linked = "fedcba9876543210fedcba9876543210fedcba98"

  it("shortens full shas in the changed text", () => {
    expect(refNoticeText({ linkRef: linked, localCommit: local, state: "changed" }, "file")).toBe(
      "This file is at 0123456; the link was made at fedcba9, and the file has changed since.",
    )
  })

  it("keeps a branch name whole and names a folder in the missing text", () => {
    expect(refNoticeText({ linkRef: "feature/x", localCommit: local, state: "missing" }, "dir")).toBe(
      "The link was made at feature/x, which this checkout doesn't have. Showing the folder at 0123456.",
    )
  })

  it("names a folder in the changed text and keeps a branch name whole", () => {
    expect(refNoticeText({ linkRef: "main", localCommit: local, state: "changed" }, "dir")).toBe(
      "This folder is at 0123456; the link was made at main, and the folder has changed since.",
    )
  })

  it("keeps the branch name main in the missing text for a file", () => {
    expect(refNoticeText({ linkRef: "main", localCommit: local, state: "missing" }, "file")).toBe(
      "The link was made at main, which this checkout doesn't have. Showing the file at 0123456.",
    )
  })

  it("shortens a full sha in the missing text", () => {
    expect(refNoticeText({ linkRef: linked, localCommit: local, state: "missing" }, "file")).toBe(
      "The link was made at fedcba9, which this checkout doesn't have. Showing the file at 0123456.",
    )
  })
})
