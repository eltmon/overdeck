/**
 * One extension popup or side panel's stream (PAN-6048 §5.10, §6): opens
 * `/ws/browser-extension?tabId=&surfaceId=`, paints each binary JPEG frame on the canvas and acks
 * it, follows `{ type: "size" }`, and reports `{ type: "closed" }`. `send` writes `close`, `resize`
 * and the pointer, wheel and key inputs (`BrowserStreamInput` shapes, surface CSS px). With
 * `fitParent` (side panels) it sends `resize` to the canvas parent's size when the socket opens
 * and whenever that box's height changes.
 */
import type { BrowserStreamInput } from '@overdeck/contracts'
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject, type WheelEvent } from 'react'

import { browserStreamModifiers } from '../../../../../lib/browserStream'
import { ensureDashboardSession } from '../../../../../lib/wsTransport'

export const BROWSER_EXTENSION_SURFACE_PATH = '/ws/browser-extension'

type SurfaceInput = Extract<BrowserStreamInput, { readonly type: 'mouse' | 'wheel' | 'key' }>
export type SurfaceMessage =
  | SurfaceInput
  | { readonly type: 'close' }
  | { readonly type: 'resize'; readonly width: number; readonly height: number }

type MouseButton = Extract<BrowserStreamInput, { type: 'mouse' }>['button']
const buttonOf = (button: number): MouseButton => (button === 0 ? 'left' : button === 1 ? 'middle' : button === 2 ? 'right' : 'none')
const pressedButtonOf = (buttons: number): MouseButton => (buttons & 1 ? 'left' : buttons & 2 ? 'right' : buttons & 4 ? 'middle' : 'none')

export const extensionSurfaceUrl = (tabId: string, surfaceId: string, location: Pick<Location, 'protocol' | 'host'> = window.location) =>
  `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${BROWSER_EXTENSION_SURFACE_PATH}?${new URLSearchParams({ tabId, surfaceId }).toString()}`

/** Draws one JPEG frame; skipped where the platform cannot decode images (tests). */
async function paint(canvas: HTMLCanvasElement | null, data: ArrayBuffer): Promise<void> {
  if (!canvas || typeof createImageBitmap !== 'function') return
  const bitmap = await createImageBitmap(new Blob([data], { type: 'image/jpeg' }))
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
  bitmap.close()
}

export interface ExtensionSurfaceStream {
  /** The surface's size in CSS px. */
  readonly size: { readonly width: number; readonly height: number }
  readonly send: (message: SurfaceMessage) => void
  /** Pointer, wheel and key handlers for the canvas. */
  readonly input: {
    readonly onPointerDown: (event: PointerEvent<HTMLCanvasElement>) => void
    readonly onPointerUp: (event: PointerEvent<HTMLCanvasElement>) => void
    readonly onPointerMove: (event: PointerEvent<HTMLCanvasElement>) => void
    readonly onWheel: (event: WheelEvent<HTMLCanvasElement>) => void
    readonly onKeyDown: (event: KeyboardEvent<HTMLCanvasElement>) => void
    readonly onKeyUp: (event: KeyboardEvent<HTMLCanvasElement>) => void
  }
}

export function useExtensionSurface(
  tabId: string | null,
  surface: { readonly surfaceId: string; readonly width: number; readonly height: number },
  /** The canvas frames are painted on; the component owns it. */
  canvasRef: RefObject<HTMLCanvasElement | null>,
  fitParent = false,
): ExtensionSurfaceStream {
  const [size, setSize] = useState({ width: surface.width, height: surface.height })
  const socketRef = useRef<WebSocket | null>(null)
  const { surfaceId } = surface

  useEffect(() => {
    if (tabId === null) return
    let stopped = false
    let ws: WebSocket | null = null
    let stopObserving = () => undefined as void
    void ensureDashboardSession()
      .catch(() => undefined)
      .then(() => {
        if (stopped) return
        ws = new WebSocket(extensionSurfaceUrl(tabId, surfaceId))
        ws.binaryType = 'arraybuffer'
        socketRef.current = ws
        const socket = ws
        const fit = () => {
          const box = canvasRef.current?.parentElement
          if (!box || socket.readyState !== WebSocket.OPEN) return
          socket.send(JSON.stringify({ type: 'resize', width: Math.round(box.clientWidth || surface.width), height: Math.round(box.clientHeight || surface.height) }))
        }
        if (fitParent) {
          ws.addEventListener('open', fit)
          const box = canvasRef.current?.parentElement
          if (box && typeof ResizeObserver === 'function') {
            let height = box.clientHeight
            const observer = new ResizeObserver(() => {
              if (box.clientHeight === height) return
              height = box.clientHeight
              fit()
            })
            observer.observe(box)
            stopObserving = () => observer.disconnect()
          }
        }
        ws.addEventListener('message', (event: MessageEvent) => {
          if (event.data instanceof ArrayBuffer) {
            socket.send(JSON.stringify({ type: 'ack' }))
            void paint(canvasRef.current, event.data).catch(() => undefined)
            return
          }
          if (typeof event.data !== 'string') return
          let message: { readonly type?: unknown; readonly width?: unknown; readonly height?: unknown }
          try {
            message = JSON.parse(event.data) as typeof message
          } catch {
            return
          }
          if (message.type === 'size' && typeof message.width === 'number' && typeof message.height === 'number') {
            setSize({ width: message.width, height: message.height })
          }
        })
      })
    return () => {
      stopped = true
      stopObserving()
      ws?.close()
      if (socketRef.current === ws) socketRef.current = null
    }
    // The surface's first size only seeds `fit`; a new size arrives as a `size` message.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId, surfaceId, canvasRef, fitParent])

  const send = (message: SurfaceMessage) => {
    const ws = socketRef.current
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
  }

  const point = (event: { readonly clientX: number; readonly clientY: number; readonly currentTarget: HTMLElement }) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }
  const mouse = (action: 'move' | 'down' | 'up', event: PointerEvent<HTMLCanvasElement>) =>
    send({
      type: 'mouse',
      action,
      ...point(event),
      button: action === 'move' ? pressedButtonOf(event.buttons) : buttonOf(event.button),
      buttons: event.buttons,
      clickCount: action === 'move' ? 0 : Math.min(3, Math.max(1, event.detail || 1)),
      modifiers: browserStreamModifiers(event),
    })
  const key = (action: 'down' | 'up', event: KeyboardEvent<HTMLCanvasElement>) => {
    const shortcut = event.ctrlKey || event.metaKey
    const text = shortcut ? undefined : [...event.key].length === 1 ? event.key : event.key === 'Enter' ? '\r' : undefined
    send({
      type: 'key',
      action,
      key: event.key,
      code: event.code,
      ...(event.keyCode ? { keyCode: event.keyCode } : {}),
      ...(action === 'down' && text !== undefined ? { text } : {}),
      modifiers: browserStreamModifiers(event),
    })
    event.preventDefault()
  }

  return {
    size,
    send,
    input: {
      onPointerDown: (event) => {
        event.currentTarget.focus({ preventScroll: true })
        mouse('down', event)
      },
      onPointerUp: (event) => mouse('up', event),
      onPointerMove: (event) => mouse('move', event),
      onWheel: (event) => send({ type: 'wheel', ...point(event), deltaX: event.deltaX, deltaY: event.deltaY, modifiers: browserStreamModifiers(event) }),
      onKeyDown: (event) => key('down', event),
      onKeyUp: (event) => key('up', event),
    },
  }
}
