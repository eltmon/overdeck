/**
 * PAN-6236 FR-6: registered MCP client names that stand for another product.
 * Grok Bot registers itself as "Cursor" (Cursor is being rebranded under xAI,
 * operator 2026-12-06), so every surface that names a waiting sign-in shows both.
 */
export interface KnownMcpClient {
  /** The `client_name` the client sends at registration. */
  registeredName: string
  /** The product a user knows it as. */
  product: string
}

export const KNOWN_MCP_CLIENTS: ReadonlyArray<KnownMcpClient> = [
  { registeredName: "Cursor", product: "Grok Bot" },
]

/** The known client for a registered name (trimmed, case-insensitive), or null. */
export function knownMcpClient(clientName: string): KnownMcpClient | null {
  const name = clientName.trim().toLowerCase()
  return KNOWN_MCP_CLIENTS.find((entry) => entry.registeredName.toLowerCase() === name) ?? null
}

/** `Cursor (Grok Bot registers as Cursor)` for a known client; the name unchanged otherwise. */
export function mcpClientLabel(clientName: string): string {
  const known = knownMcpClient(clientName)
  return known ? `${clientName} (${known.product} registers as ${known.registeredName})` : clientName
}
