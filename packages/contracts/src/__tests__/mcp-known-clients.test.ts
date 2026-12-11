import { describe, expect, it } from "vitest"

import { KNOWN_MCP_CLIENTS, knownMcpClient, mcpClientLabel } from "../mcp-known-clients"
import * as contracts from "../index"

describe("mcp known clients (PAN-6236 FR-6)", () => {
  it("labels Cursor as Grok Bot", () => {
    expect(mcpClientLabel("Cursor")).toBe("Cursor (Grok Bot registers as Cursor)")
  })

  it("matches the trimmed name case-insensitively and rejects near misses", () => {
    expect(knownMcpClient(" cursor ")).toEqual({ registeredName: "Cursor", product: "Grok Bot" })
    expect(knownMcpClient("Cursorx")).toBeNull()
  })

  it("returns other names unchanged", () => {
    expect(mcpClientLabel("ChatGPT")).toBe("ChatGPT")
    expect(mcpClientLabel("Claude")).toBe("Claude")
  })

  it("is re-exported from the package index", () => {
    expect(contracts.knownMcpClient).toBe(knownMcpClient)
    expect(contracts.mcpClientLabel).toBe(mcpClientLabel)
    expect(contracts.KNOWN_MCP_CLIENTS).toBe(KNOWN_MCP_CLIENTS)
  })
})
