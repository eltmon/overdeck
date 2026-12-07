// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/client-runtime/src/preview/serverBrowserStream.ts @ c60c07ab2a1
/**
 * The dashboard's `/ws/browser` client (PAN-6038, FR-1, FR-4, PRD §6.6). Streams one tab: binary
 * messages are JPEG frames (a 0-byte one is the server timing the link and is never painted),
 * each acked with `{"type":"ack"}`; text messages are the JSON outputs of
 * `@overdeck/contracts` `browser-stream.ts`, decoded with its schema.
 *
 * Close codes: 4404 → `gone` (no reconnect); 4503 → `unavailable`; 1012 → reconnect at once;
 * 4401, 1008, or 1006 before open → the session is refreshed and the client retries, and after
 * three refusals it reports `unauthorized` (PAN-6051 D-15: a 1006 before open counts only while
 * `isLinkLive()` says the link to the machine is up; an unreachable machine just reconnects); anything else reconnects with backoff
 * `min(500 · 2ⁿ, 10 000)` ms. `send` drops every input except `takeControl` and (PAN-6039) the
 * chrome's `adjust` unless this viewer controls the tab; both still need an operating viewer.
 *
 * Adapted from t3code: no gt-i18n (plain English) and no DeviceHubAccess (the URL is the
 * dashboard's own host, after `ensureDashboardSession`, as XTerminal does); one `onOutput`
 * callback replaces the per-type ones; the file-chooser upload URL is the dashboard route.
 */
import {
  BROWSER_STREAM_CLOSE,
  BROWSER_STREAM_PATH,
  BrowserViewerOutput,
  type BrowserStreamInput,
} from '@overdeck/contracts'
import { Option, Schema } from 'effect'

import { dashboardMutationJsonHeaders, ensureDashboardSession } from './wsTransport'

export type BrowserStreamControl = Extract<BrowserViewerOutput, { readonly type: 'control' }>
export type BrowserStreamUnavailable = Extract<BrowserViewerOutput, { readonly type: 'unavailable' }>

export const BROWSER_STREAM_BACKOFF_BASE_MS = 500
export const BROWSER_STREAM_BACKOFF_MAX_MS = 10_000
export const MAX_UNAUTHORIZED_REFUSALS = 3

const ACK_MESSAGE = JSON.stringify({ type: 'ack' })
const decodeOutput = Schema.decodeUnknownOption(Schema.fromJsonString(BrowserViewerOutput))

export interface BrowserStreamTarget {
  readonly tabId: string
  /** Viewer backing-store size in device px. The server never sends larger frames. */
  readonly maxWidth: number
  readonly maxHeight: number
  /** JPEG quality 1–100; the server's default (70) when absent (PAN-6051 D-17: the phone sends 50). */
  readonly quality?: number
  /** PAN-6050: false asks for every output but no frames (a native desktop tab's own pane). */
  readonly frames?: boolean
}

export interface BrowserStreamEvents {
  readonly onFrame: (jpeg: ArrayBuffer) => void
  /** Every JSON output, in order (tab, viewport, control, prompts, popup, stats). */
  readonly onOutput: (output: BrowserViewerOutput) => void
  /** True while the socket is open; false while it reconnects. */
  readonly onConnectedChange: (connected: boolean) => void
  /** The tab closed or never existed (4404). The client stops. */
  readonly onGone: () => void
  /** The engine cannot run (4503). The client stops. */
  readonly onUnavailable: (unavailable: BrowserStreamUnavailable) => void
  /** The dashboard session ended; reloading the dashboard signs in again. The client stops. */
  readonly onUnauthorized: () => void
}

export interface BrowserStreamClient {
  /** Sends one input; false when it was dropped. */
  readonly send: (input: BrowserStreamInput) => boolean
  readonly stop: () => void
}

/** The `/ws/browser` URL on the dashboard's own host. */
export const browserStreamUrl = (target: BrowserStreamTarget, location: Pick<Location, 'protocol' | 'host'> = window.location) => {
  const query = new URLSearchParams({
    tabId: target.tabId,
    maxWidth: String(Math.max(1, Math.round(target.maxWidth))),
    maxHeight: String(Math.max(1, Math.round(target.maxHeight))),
    ...(target.frames === false ? { frames: '0' } : {}),
  })
  if (target.quality !== undefined) query.set('quality', String(Math.min(100, Math.max(1, Math.round(target.quality)))))
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${BROWSER_STREAM_PATH}?${query.toString()}`
}

/** The upload route that answers a page's file chooser (an empty form cancels it). */
export const browserFileChooserUploadUrl = (tabId: string, chooserId: string) =>
  `/api/browser/tabs/${encodeURIComponent(tabId)}/file-chooser/${encodeURIComponent(chooserId)}`

/** Uploads files for the controller's file chooser; no files cancels the page's picker. */
export async function uploadBrowserFiles(
  tabId: string,
  chooserId: string,
  files: ReadonlyArray<Blob & { readonly name?: string }>,
): Promise<void> {
  const body = new FormData()
  for (const file of files) body.append('file', file, file.name ?? 'file')
  // The route is a dashboard mutation: it needs the CSRF header; the browser sets the multipart type.
  const headers: Record<string, string> = { ...(await dashboardMutationJsonHeaders()) }
  delete headers['Content-Type']
  const response = await fetch(browserFileChooserUploadUrl(tabId, chooserId), { method: 'POST', body, credentials: 'include', headers })
  if (!response.ok) throw new Error((await response.text()) || 'The upload was refused.')
}

/** Modifier bits of `mouse`, `wheel` and `key` inputs. */
export const browserStreamModifiers = (event: {
  readonly altKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
}): number => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)

/** What the control strip says about who controls the tab. */
export const browserStreamControlLabel = (control: BrowserStreamControl | null): string => {
  if (!control) return 'Connecting…'
  if (control.controller === 'you') return 'You have control'
  if (control.controller === 'agent') return `${control.agent?.label ?? 'An agent'} is using this tab`
  if (control.controller === 'another-viewer') return 'Another viewer has control'
  return 'Watching'
}

const parseUnavailableReason = (reason: string): BrowserStreamUnavailable => {
  let parsed: unknown
  try {
    parsed = JSON.parse(reason)
  } catch {
    parsed = null
  }
  const code = typeof parsed === 'object' && parsed !== null ? (parsed as { reason?: unknown }).reason : undefined
  const decoded = decodeOutput(JSON.stringify({ type: 'unavailable', reason: code, message: "Overdeck's browser cannot run on this machine.", fixCommand: null }))
  return Option.isSome(decoded) && decoded.value.type === 'unavailable'
    ? decoded.value
    : { type: 'unavailable', reason: 'launch_failed', message: "Overdeck's browser cannot run on this machine.", fixCommand: null }
}

export function createBrowserStreamClient(
  target: BrowserStreamTarget,
  events: BrowserStreamEvents,
  options: {
    readonly ensureSession?: () => Promise<void>
    /** PAN-6051 D-15: false while the secure link to the machine is down; defaults to always live. */
    readonly isLinkLive?: () => boolean
  } = {},
): BrowserStreamClient {
  const ensureSession = options.ensureSession ?? (() => ensureDashboardSession())
  const isLinkLive = options.isLinkLive ?? (() => true)
  const url = browserStreamUrl(target)
  let stopped = false
  let socket: WebSocket | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let failures = 0
  let refusals = 0
  let control: BrowserStreamControl | null = null

  const schedule = (delayMs: number) => {
    retryTimer = setTimeout(() => {
      retryTimer = null
      void connect()
    }, delayMs)
  }

  const connect = async () => {
    if (stopped) return
    await ensureSession().catch(() => undefined)
    if (stopped) return
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    socket = ws
    let opened = false
    let unavailable: BrowserStreamUnavailable | null = null
    ws.addEventListener('open', () => {
      if (socket !== ws) return
      opened = true
      refusals = 0
      events.onConnectedChange(true)
    })
    ws.addEventListener('message', (event: MessageEvent) => {
      if (socket !== ws) return
      if (event.data instanceof ArrayBuffer) {
        failures = 0
        ws.send(ACK_MESSAGE)
        // An empty message is the server timing the link by its ack.
        if (event.data.byteLength > 0) events.onFrame(event.data)
        return
      }
      if (typeof event.data !== 'string') return
      const decoded = decodeOutput(event.data)
      if (Option.isNone(decoded)) return
      const output = decoded.value
      if (output.type === 'control') control = output
      if (output.type === 'viewport') failures = 0
      if (output.type === 'unavailable') {
        unavailable = output
        return
      }
      events.onOutput(output)
    })
    ws.addEventListener('close', (event: CloseEvent) => {
      if (socket !== ws) return
      socket = null
      control = null
      if (opened) events.onConnectedChange(false)
      if (stopped) return
      if (event.code === BROWSER_STREAM_CLOSE.tabGone) {
        stopped = true
        events.onGone()
        return
      }
      if (event.code === BROWSER_STREAM_CLOSE.unavailable) {
        stopped = true
        events.onUnavailable(unavailable ?? parseUnavailableReason(event.reason))
        return
      }
      if (event.code === BROWSER_STREAM_CLOSE.reconnect) {
        schedule(0)
        return
      }
      // Rejected upgrades surface as 1006 before open; so does a dial to an unreachable machine (D-15).
      if (event.code === BROWSER_STREAM_CLOSE.revoked || event.code === 1008 || (!opened && event.code === 1006 && isLinkLive())) {
        refusals += 1
        if (refusals >= MAX_UNAUTHORIZED_REFUSALS) {
          stopped = true
          events.onUnauthorized()
          return
        }
      }
      schedule(Math.min(BROWSER_STREAM_BACKOFF_BASE_MS * 2 ** failures++, BROWSER_STREAM_BACKOFF_MAX_MS))
    })
    ws.addEventListener('error', () => ws.close())
  }

  void connect()

  return {
    send: (input) => {
      if (socket?.readyState !== WebSocket.OPEN) return false
      if (!control?.canOperate) return false
      if (input.type !== 'takeControl' && input.type !== 'adjust' && control.controller !== 'you') return false
      socket.send(JSON.stringify(input))
      return true
    },
    stop: () => {
      stopped = true
      if (retryTimer !== null) clearTimeout(retryTimer)
      retryTimer = null
      const ws = socket
      socket = null
      control = null
      ws?.close()
    },
  }
}

export interface BrowserFramePainter {
  readonly paint: (jpeg: ArrayBuffer) => void
  readonly stop: () => void
}

/** One decode at a time, keeping only the latest waiting frame for slow viewers. */
export function createBrowserFramePainter(canvas: HTMLCanvasElement, onPainted?: () => void): BrowserFramePainter {
  const context = canvas.getContext('2d')
  let stopped = false
  let decoding = false
  let waiting: ArrayBuffer | null = null
  const draw = (jpeg: ArrayBuffer) => {
    decoding = true
    void createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }))
      .then((bitmap) => {
        if (stopped || !context) {
          bitmap.close()
          return
        }
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width
          canvas.height = bitmap.height
        }
        context.drawImage(bitmap, 0, 0)
        bitmap.close()
        onPainted?.()
      })
      .catch(() => undefined)
      .finally(() => {
        decoding = false
        const next = waiting
        waiting = null
        if (next && !stopped) draw(next)
      })
  }
  return {
    paint: (jpeg) => {
      if (stopped) return
      if (decoding) waiting = jpeg
      else draw(jpeg)
    },
    stop: () => {
      stopped = true
      waiting = null
    },
  }
}
