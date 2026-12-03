import { describe, expect, it } from "vitest"

import {
  decodeControlFrame,
  decodeRelayTicketKey,
  isAllocatableRelayLabel,
  RELAY_CONTROL_HOST,
  relayHostnameFor,
  relayLabelOf,
  RESERVED_RELAY_LABELS,
  signRelayTicket,
  verifyRelayTicket,
  type RelayTicketPayload,
} from "../index"

// Keys are built at runtime so no committed literal looks like a secret.
function keyOf(fill: number): Uint8Array {
  const decoded = decodeRelayTicketKey(Buffer.alloc(32, fill).toString("base64"))
  if (decoded === null) throw new Error("test key did not decode")
  return decoded
}

const KEY = keyOf(7)
const OTHER_KEY = keyOf(9)

const PAYLOAD: RelayTicketPayload = {
  v: 1,
  hostname: relayHostnameFor("abcdefghijk2"),
  userId: "user-1",
  deviceId: "device-1",
  iat: 1_800_000_000_000,
  exp: 1_800_000_600_000,
}

/** Replace the first character of one ticket part with a different base64url character. */
function tamperFirstChar(ticket: string, partIndex: 0 | 1): string {
  const parts = ticket.split(".")
  const part = parts[partIndex] ?? ""
  const first = part[0] === "A" ? "B" : "A"
  parts[partIndex] = first + part.slice(1)
  return parts.join(".")
}

describe("relay tickets", () => {
  it("verifies a ticket signed with the same key", async () => {
    const ticket = await signRelayTicket(KEY, PAYLOAD)
    expect(ticket).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(await verifyRelayTicket(KEY, ticket, PAYLOAD.iat)).toEqual({ ok: true, payload: PAYLOAD })
  })

  it("refuses a key that is not 32 bytes when signing", async () => {
    await expect(signRelayTicket(new Uint8Array(31), PAYLOAD)).rejects.toThrow("relay ticket key must be 32 bytes")
  })

  it("answers bad_signature for a tampered payload, a tampered signature or another key", async () => {
    const ticket = await signRelayTicket(KEY, PAYLOAD)
    expect(await verifyRelayTicket(KEY, tamperFirstChar(ticket, 0), PAYLOAD.iat)).toEqual({
      ok: false,
      reason: "bad_signature",
    })
    expect(await verifyRelayTicket(KEY, tamperFirstChar(ticket, 1), PAYLOAD.iat)).toEqual({
      ok: false,
      reason: "bad_signature",
    })
    expect(await verifyRelayTicket(OTHER_KEY, ticket, PAYLOAD.iat)).toEqual({ ok: false, reason: "bad_signature" })
  })

  it("answers malformed for tickets of the wrong shape", async () => {
    for (const ticket of ["abc", "a.b.c", "a+b.c", "a".repeat(2_049)]) {
      expect(await verifyRelayTicket(KEY, ticket, PAYLOAD.iat)).toEqual({ ok: false, reason: "malformed" })
    }
  })

  it("answers malformed for a validly signed payload with another protocol version", async () => {
    const ticket = await signRelayTicket(KEY, { ...PAYLOAD, v: 2 } as unknown as RelayTicketPayload)
    expect(await verifyRelayTicket(KEY, ticket, PAYLOAD.iat)).toEqual({ ok: false, reason: "malformed" })
  })

  it("answers expired at exp and ok one millisecond before", async () => {
    const ticket = await signRelayTicket(KEY, PAYLOAD)
    expect(await verifyRelayTicket(KEY, ticket, PAYLOAD.exp)).toEqual({ ok: false, reason: "expired" })
    expect(await verifyRelayTicket(KEY, ticket, PAYLOAD.exp - 1)).toEqual({ ok: true, payload: PAYLOAD })
  })
})

describe("decodeControlFrame", () => {
  const STREAM_ID = "0123456789abcdef0123456789abcdef"

  it("decodes relay-received frames and drops unknown keys", () => {
    expect(decodeControlFrame(JSON.stringify({ type: "hello", v: 1, ticket: "t.s", x: 1 }), "relay")).toEqual({
      type: "hello",
      v: 1,
      ticket: "t.s",
    })
    expect(decodeControlFrame(JSON.stringify({ type: "refresh", ticket: "t.s", x: 1 }), "relay")).toEqual({
      type: "refresh",
      ticket: "t.s",
    })
  })

  it("decodes machine-received frames and drops unknown keys", () => {
    expect(decodeControlFrame(JSON.stringify({ type: "ready", hostname: PAYLOAD.hostname, x: 1 }), "machine")).toEqual({
      type: "ready",
      hostname: PAYLOAD.hostname,
    })
    expect(
      decodeControlFrame(
        JSON.stringify({ type: "open", streamId: STREAM_ID, clientIp: "203.0.113.5", clientPort: 443, x: 1 }),
        "machine",
      ),
    ).toEqual({ type: "open", streamId: STREAM_ID, clientIp: "203.0.113.5", clientPort: 443 })
    expect(decodeControlFrame(JSON.stringify({ type: "error", code: "busy", x: 1 }), "machine")).toEqual({
      type: "error",
      code: "busy",
    })
  })

  it("returns null for a frame meant for the other role", () => {
    expect(decodeControlFrame(JSON.stringify({ type: "hello", v: 1, ticket: "t.s" }), "machine")).toBeNull()
    expect(decodeControlFrame(JSON.stringify({ type: "refresh", ticket: "t.s" }), "machine")).toBeNull()
    expect(decodeControlFrame(JSON.stringify({ type: "ready", hostname: PAYLOAD.hostname }), "relay")).toBeNull()
    expect(
      decodeControlFrame(
        JSON.stringify({ type: "open", streamId: STREAM_ID, clientIp: "203.0.113.5", clientPort: 443 }),
        "relay",
      ),
    ).toBeNull()
    expect(decodeControlFrame(JSON.stringify({ type: "error", code: "busy" }), "relay")).toBeNull()
  })

  it("returns null for oversized, invalid or wrongly typed frames", () => {
    const oversized = JSON.stringify({ type: "refresh", ticket: "t", pad: "" })
    const padded = oversized.replace('"pad":""', `"pad":"${"x".repeat(4_097 - oversized.length)}"`)
    expect(new TextEncoder().encode(padded).length).toBe(4_097)
    expect(decodeControlFrame(padded, "relay")).toBeNull()
    expect(
      decodeControlFrame(
        JSON.stringify({ type: "open", streamId: STREAM_ID.slice(1), clientIp: "203.0.113.5", clientPort: 443 }),
        "machine",
      ),
    ).toBeNull()
    expect(
      decodeControlFrame(
        JSON.stringify({ type: "open", streamId: STREAM_ID, clientIp: "203.0.113.5", clientPort: 70_000 }),
        "machine",
      ),
    ).toBeNull()
    expect(decodeControlFrame(JSON.stringify({ type: "error", code: "nope" }), "machine")).toBeNull()
    expect(decodeControlFrame(JSON.stringify({ type: "hello", v: 2, ticket: "t.s" }), "relay")).toBeNull()
    expect(decodeControlFrame("[]", "relay")).toBeNull()
    expect(decodeControlFrame("not json", "machine")).toBeNull()
  })
})

describe("relay ticket key and hostnames", () => {
  it("decodes a 32-byte base64 key and refuses anything else", () => {
    expect(decodeRelayTicketKey(Buffer.alloc(32, 7).toString("base64"))?.length).toBe(32)
    expect(decodeRelayTicketKey(Buffer.alloc(31, 7).toString("base64"))).toBeNull()
    expect(decodeRelayTicketKey("!!")).toBeNull()
    expect(decodeRelayTicketKey(undefined)).toBeNull()
  })

  it("allocates only unreserved labels of the relay shape", () => {
    for (const label of RESERVED_RELAY_LABELS) expect(isAllocatableRelayLabel(label)).toBe(false)
    expect(isAllocatableRelayLabel("Abcdefghijkl")).toBe(false)
    expect(isAllocatableRelayLabel("1bcdefghijkl")).toBe(false)
    expect(isAllocatableRelayLabel("abcdefghijk2")).toBe(true)
  })

  it("reads the label of a relay hostname case-insensitively", () => {
    expect(relayLabelOf("ABCDEFGHIJK2.MCP.OVERDECK.AI")).toBe("abcdefghijk2")
    expect(relayLabelOf(RELAY_CONTROL_HOST)).toBeNull()
  })
})
