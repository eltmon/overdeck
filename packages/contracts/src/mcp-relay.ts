// MCP relay wire contract (PAN-5058 D-2, D-4, D-5; PAN-5490 W-1): the hostname rules for
// `<label>.mcp.overdeck.ai`, the relay ticket codec the account Worker signs and the relay
// verifies, and the control frames a machine and the relay exchange on the tunnel socket.
//
// Runtime-import-free (like connect.ts): the account Worker and the relay import this file by
// relative path, so it may only `import type`. It imports nothing.
//
// A relay ticket is `<base64url(payloadJson)>.<base64url(HMAC-SHA256(key, payloadJsonBytes))>`.
// It carries no device token and no secret, so the device token never reaches the relay.
//
// PAN-6240: the shared address `mcp.overdeck.ai` adds two optional frame fields: `hello.shared`
// (the machine opts in with a display label) and `open.via: "gateway"` (a stream the relay's
// gateway opened); `ready.gateway: true` says the relay runs that gateway.

export const MCP_RELAY_PROTOCOL = 1
export const RELAY_HOST_SUFFIX = ".mcp.overdeck.ai"
/** The relay's own hostname, outside the `*.mcp.overdeck.ai` user wildcard. */
export const RELAY_CONTROL_HOST = "mcp-relay.overdeck.ai"
export const RELAY_TUNNEL_PATH = "/v1/tunnel"
export const RELAY_STREAM_PATH_PREFIX = "/v1/stream/"
export const RELAY_LABEL_RE = /^[a-z][a-z2-7]{11}$/
export const RELAY_HOSTNAME_RE = /^[a-z][a-z2-7]{11}\.mcp\.overdeck\.ai$/
export const RESERVED_RELAY_LABELS: ReadonlySet<string> = new Set(["relay", "mcp", "www", "api", "admin", "status"])
/** Active relay hostnames one account may hold (PAN-5490 FR-5). */
export const MAX_ACTIVE_RELAY_HOSTNAMES = 5
/** How long a relay ticket is valid. */
export const TICKET_TTL_MS = 600_000
/** How often a machine fetches a fresh ticket and sends `refresh`. */
export const TICKET_REFRESH_MS = 300_000
/** How long the relay keeps a tunnel open past its ticket's `exp` while a refresh is in flight. */
export const TICKET_GRACE_MS = 30_000
export const STREAM_OPEN_TIMEOUT_MS = 10_000
/** Largest control frame, in UTF-8 bytes. */
export const MAX_CONTROL_FRAME_BYTES = 4_096
/** Longest relay ticket, in characters. */
export const MAX_TICKET_CHARS = 2_048
/** Length of the decoded `MCP_RELAY_TICKET_KEY` secret. */
export const RELAY_TICKET_KEY_BYTES = 32
/** Close code the relay sends to a tunnel that a newer tunnel for the same hostname replaced. */
export const TUNNEL_REPLACED_CLOSE_CODE = 4011
export const STREAM_ID_RE = /^[0-9a-f]{32}$/
/** Holds connect.ts's `PLANS_PAGE` as text, because this file imports nothing; connect.test.ts compares them. */
export const RELAY_ADDON_REQUIRED_MESSAGE =
  "Public MCP through overdeck.ai needs the relay add-on. Add it on account.overdeck.ai/account#plans, or publish Public MCP with Tailscale Funnel."
export const RELAY_HOSTNAME_LIMIT_MESSAGE =
  "This account already has 5 relay hostnames. Remove a machine you no longer use on your account page, then try again."

// ── Shared address (PAN-6240) ─────────────────────────────────────────────────

/** The shared MCP address (PAN-6240). TLS ends at the relay; overdeck.ai can read it. */
export const SHARED_MCP_HOST = "mcp.overdeck.ai"
export const SHARED_MCP_URL = "https://mcp.overdeck.ai/mcp"
/** Where a machine's authorize page sends the browser back to the gateway (PAN-6240 D-3). */
export const SHARED_MACHINE_CALLBACK_URL = "https://mcp.overdeck.ai/oauth/machine-callback"
export const MAX_SHARED_LABEL_CHARS = 64

/** A machine's opt-in to the shared address, sent in `hello`. */
export interface SharedDeclaration {
  readonly label: string
}

// C0 controls, DEL and C1 controls.
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/

/** A display label: 1 to 64 characters, no C0/C1 control characters, no surrounding whitespace. */
export function isSharedLabel(value: unknown): value is string {
  if (typeof value !== "string") return false
  const chars = [...value].length
  if (chars < 1 || chars > MAX_SHARED_LABEL_CHARS) return false
  if (CONTROL_CHAR_RE.test(value)) return false
  return value.trim() === value
}

// ── Hostnames ─────────────────────────────────────────────────────────────────

/** True when `label` has the relay label shape and is not reserved. */
export function isAllocatableRelayLabel(label: string): boolean {
  return RELAY_LABEL_RE.test(label) && !RESERVED_RELAY_LABELS.has(label)
}

export function relayHostnameFor(label: string): string {
  return `${label}${RELAY_HOST_SUFFIX}`
}

/** The label of a relay hostname (case-insensitive), or `null` when it is not one. */
export function relayLabelOf(hostname: string): string | null {
  const lower = hostname.toLowerCase()
  if (!RELAY_HOSTNAME_RE.test(lower)) return null
  return lower.slice(0, lower.length - RELAY_HOST_SUFFIX.length)
}

// ── base64url ─────────────────────────────────────────────────────────────────

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

function toBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function binaryToBytes(binary: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL_RE.test(text)) return null
  const standard = text.replace(/-/g, "+").replace(/_/g, "/")
  const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4)
  try {
    return binaryToBytes(atob(padded))
  } catch {
    return null
  }
}

/**
 * Decode the `MCP_RELAY_TICKET_KEY` secret: standard base64 of exactly 32 bytes, surrounding
 * whitespace ignored (PAN-5490 D-9). Anything else is `null` ("not configured").
 */
export function decodeRelayTicketKey(base64: string | undefined): Uint8Array | null {
  if (base64 === undefined) return null
  const trimmed = base64.trim()
  if (trimmed === "") return null
  let bytes: Uint8Array
  try {
    bytes = binaryToBytes(atob(trimmed))
  } catch {
    return null
  }
  return bytes.length === RELAY_TICKET_KEY_BYTES ? bytes : null
}

// ── Relay tickets ─────────────────────────────────────────────────────────────

export interface RelayTicketPayload {
  readonly v: 1
  readonly hostname: string
  readonly userId: string
  readonly deviceId: string
  readonly iat: number
  readonly exp: number
}

export type RelayTicketVerdict =
  | { readonly ok: true; readonly payload: RelayTicketPayload }
  | { readonly ok: false; readonly reason: "malformed" | "bad_signature" | "expired" }

const MAX_TICKET_ID_CHARS = 64

function importTicketKey(key: Uint8Array) {
  return crypto.subtle.importKey("raw", Uint8Array.from(key), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ])
}

/** Sign a relay ticket with the 32-byte ticket key. Throws for a key of another length. */
export async function signRelayTicket(key: Uint8Array, payload: RelayTicketPayload): Promise<string> {
  if (key.length !== RELAY_TICKET_KEY_BYTES) throw new Error("relay ticket key must be 32 bytes")
  const json = JSON.stringify({
    v: payload.v,
    hostname: payload.hostname,
    userId: payload.userId,
    deviceId: payload.deviceId,
    iat: payload.iat,
    exp: payload.exp,
  })
  const payloadBytes = new TextEncoder().encode(json)
  const cryptoKey = await importTicketKey(key)
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, payloadBytes))
  return `${toBase64Url(payloadBytes)}.${toBase64Url(signature)}`
}

function isTicketId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TICKET_ID_CHARS
}

function parseTicketPayload(payloadBytes: Uint8Array<ArrayBuffer>): RelayTicketPayload | null {
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payloadBytes))
  } catch {
    return null
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const { v, hostname, userId, deviceId, iat, exp } = record
  if (v !== MCP_RELAY_PROTOCOL) return null
  if (typeof hostname !== "string" || !RELAY_HOSTNAME_RE.test(hostname)) return null
  if (!isTicketId(userId) || !isTicketId(deviceId)) return null
  if (typeof iat !== "number" || !Number.isSafeInteger(iat)) return null
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return null
  if (exp <= iat) return null
  return { v: MCP_RELAY_PROTOCOL, hostname, userId, deviceId, iat, exp }
}

/**
 * Verify a relay ticket (PAN-5490 D-10): shape, then the HMAC signature (constant time, via
 * `crypto.subtle.verify`), then the payload JSON, then expiry (`nowMs >= exp` is expired).
 */
export async function verifyRelayTicket(key: Uint8Array, ticket: string, nowMs: number): Promise<RelayTicketVerdict> {
  if (ticket.length > MAX_TICKET_CHARS) return { ok: false, reason: "malformed" }
  const parts = ticket.split(".")
  if (parts.length !== 2) return { ok: false, reason: "malformed" }
  const payloadBytes = fromBase64Url(parts[0] ?? "")
  const signature = fromBase64Url(parts[1] ?? "")
  if (payloadBytes === null || signature === null) return { ok: false, reason: "malformed" }
  if (key.length !== RELAY_TICKET_KEY_BYTES) return { ok: false, reason: "bad_signature" }
  const cryptoKey = await importTicketKey(key)
  const valid = await crypto.subtle.verify("HMAC", cryptoKey, signature, payloadBytes)
  if (!valid) return { ok: false, reason: "bad_signature" }
  const payload = parseTicketPayload(payloadBytes)
  if (payload === null) return { ok: false, reason: "malformed" }
  if (nowMs >= payload.exp) return { ok: false, reason: "expired" }
  return { ok: true, payload }
}

// ── Control frames ────────────────────────────────────────────────────────────

export type RelayErrorCode = "bad_ticket" | "expired" | "replaced" | "bad_frame" | "busy"
export const RELAY_ERROR_CODES: readonly RelayErrorCode[] = ["bad_ticket", "expired", "replaced", "bad_frame", "busy"]

/** Frames the relay receives (machine → relay). */
export type RelayReceivedFrame =
  | { readonly type: "hello"; readonly v: 1; readonly ticket: string; readonly shared?: SharedDeclaration }
  | { readonly type: "refresh"; readonly ticket: string }

/** Frames the machine receives (relay → machine). */
export type MachineReceivedFrame =
  | { readonly type: "ready"; readonly hostname: string; readonly gateway?: true }
  | {
      readonly type: "open"
      readonly streamId: string
      readonly clientIp: string
      readonly clientPort: number
      readonly via?: "gateway"
    }
  | { readonly type: "error"; readonly code: RelayErrorCode }

const CLIENT_IP_RE = /^[0-9A-Fa-f:.]{2,45}$/

function isFrameTicket(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TICKET_CHARS
}

function isRelayErrorCode(value: unknown): value is RelayErrorCode {
  return typeof value === "string" && (RELAY_ERROR_CODES as readonly string[]).includes(value)
}

function decodeRelayReceived(frame: Record<string, unknown>): RelayReceivedFrame | null {
  switch (frame.type) {
    case "hello": {
      if (frame.v !== MCP_RELAY_PROTOCOL || !isFrameTicket(frame.ticket)) return null
      if (frame.shared === undefined) return { type: "hello", v: MCP_RELAY_PROTOCOL, ticket: frame.ticket }
      // A malformed declaration is a bad frame, never read as "not shared".
      const shared = frame.shared
      if (typeof shared !== "object" || shared === null || Array.isArray(shared)) return null
      const label = (shared as Record<string, unknown>).label
      if (!isSharedLabel(label)) return null
      return { type: "hello", v: MCP_RELAY_PROTOCOL, ticket: frame.ticket, shared: { label } }
    }
    case "refresh":
      if (!isFrameTicket(frame.ticket)) return null
      return { type: "refresh", ticket: frame.ticket }
    default:
      return null
  }
}

function decodeMachineReceived(frame: Record<string, unknown>): MachineReceivedFrame | null {
  switch (frame.type) {
    case "ready":
      if (typeof frame.hostname !== "string" || !RELAY_HOSTNAME_RE.test(frame.hostname)) return null
      if (frame.gateway === undefined) return { type: "ready", hostname: frame.hostname }
      if (frame.gateway !== true) return null
      return { type: "ready", hostname: frame.hostname, gateway: true }
    case "open": {
      const { streamId, clientIp, clientPort, via } = frame
      if (typeof streamId !== "string" || !STREAM_ID_RE.test(streamId)) return null
      if (typeof clientIp !== "string" || !CLIENT_IP_RE.test(clientIp)) return null
      if (typeof clientPort !== "number" || !Number.isInteger(clientPort) || clientPort < 0 || clientPort > 65_535) {
        return null
      }
      if (via === undefined) return { type: "open", streamId, clientIp, clientPort }
      if (via !== "gateway") return null
      return { type: "open", streamId, clientIp, clientPort, via: "gateway" }
    }
    case "error":
      if (!isRelayErrorCode(frame.code)) return null
      return { type: "error", code: frame.code }
    default:
      return null
  }
}

/**
 * Decode one control frame for its receiver: `role` names who received it. Returns a frame
 * holding only the known keys (unknown keys are dropped, PAN-5490 D-11), or `null` for a frame
 * over 4 KiB, invalid JSON, an unknown type, a frame meant for the other role, or a field of the
 * wrong type.
 */
export function decodeControlFrame(text: string, role: "relay"): RelayReceivedFrame | null
export function decodeControlFrame(text: string, role: "machine"): MachineReceivedFrame | null
export function decodeControlFrame(
  text: string,
  role: "relay" | "machine",
): RelayReceivedFrame | MachineReceivedFrame | null {
  if (new TextEncoder().encode(text).length > MAX_CONTROL_FRAME_BYTES) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const frame = value as Record<string, unknown>
  if (typeof frame.type !== "string") return null
  return role === "relay" ? decodeRelayReceived(frame) : decodeMachineReceived(frame)
}
