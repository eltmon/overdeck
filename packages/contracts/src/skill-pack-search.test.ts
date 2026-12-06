import { describe, expect, it } from "vitest"
import { packMetadataMatches, packSearchNeedle } from "./skill-pack-search"

describe("packMetadataMatches (PAN-6152)", () => {
  it("matches the author, case-insensitive through packSearchNeedle", () => {
    expect(packMetadataMatches({ id: "pstack", author: "poteto" }, "poteto")).toBe(true)
    expect(packMetadataMatches({ id: "pstack", author: "poteto" }, packSearchNeedle("  POTETO "))).toBe(true)
  })

  it("matches a substring of the id, display name, author or an alias", () => {
    expect(packMetadataMatches({ id: "pstack", author: "poteto" }, "pot")).toBe(true)
    expect(packMetadataMatches({ id: "hyperframes" }, "frames")).toBe(true)
    expect(packMetadataMatches({ id: "atlassian", displayName: "Atlassian Rovo" }, "rovo")).toBe(true)
    expect(packMetadataMatches({ id: "gstack", aliases: ["garrytan", "garry tan"] }, "garry t")).toBe(true)
  })

  it("never matches an empty needle", () => {
    expect(packMetadataMatches({ id: "pstack", author: "poteto" }, "")).toBe(false)
    expect(packMetadataMatches({ id: "pstack" }, packSearchNeedle("   "))).toBe(false)
  })

  it("never matches on the summary", () => {
    expect(packMetadataMatches({ id: "x", summary: "video skills" }, "video")).toBe(false)
  })

  it("does not throw on null fields", () => {
    const pack = { id: "impeccable", displayName: null, author: null, aliases: null, summary: null }
    expect(packMetadataMatches(pack, "impec")).toBe(true)
    expect(packMetadataMatches(pack, "poteto")).toBe(false)
  })
})
