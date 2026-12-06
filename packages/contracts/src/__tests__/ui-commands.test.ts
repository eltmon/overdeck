import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { UiCommand, projectDeckKey, uiOpenSummary } from "../ui-commands"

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
    expect(projectDeckKey({ key: "panopticon-cli", name: "overdeck" })).toBe("overdeck")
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
      uiOpenSummary({ deckKey: "overdeck", rootId: "project:panopticon-cli", relPath: "features/mission-control.mdx" }),
    ).toBe("Opened features/mission-control.mdx in overdeck")
  })

  it("names the issue workspace when relPath is empty and rootId is an issue root", () => {
    expect(uiOpenSummary({ deckKey: "overdeck", rootId: "issue:PAN-5295", relPath: "" })).toBe(
      "Opened the PAN-5295 workspace in overdeck",
    )
  })

  it("names the root folder when relPath is empty and rootId is not an issue root", () => {
    expect(uiOpenSummary({ deckKey: "overdeck", rootId: "project:panopticon-cli", relPath: "" })).toBe(
      "Opened root folder in overdeck",
    )
  })
})
