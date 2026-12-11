/**
 * PAN-6050 (P14): the renderer's access to the desktop app's native browser tabs. Null outside
 * the desktop app and in desktop builds without the bridge.
 */

/** The `<webview>` preferences attribute; desktop main forces the same values (webview-guard.ts). */
export const NATIVE_WEBVIEW_PREFERENCES = 'contextIsolation=true,sandbox=true,nodeIntegration=false'

/**
 * Where a guest no pane shows waits: inside the window, transparent and under the dashboard.
 * WI-28 found that Chromium stops painting a guest that lies wholly outside the window, so an
 * off-screen guest gave agents and other viewers no frames; one inside the window keeps painting.
 */
export const PARKED_GUEST = { left: 0, top: 0, width: 1280, height: 800 } as const

export function desktopBrowserBridge(): OverdeckDesktopBrowserBridge | null {
  if (typeof window === 'undefined') return null
  const bridge = window.overdeckBridge
  return bridge?.isDesktopApp() === true ? (bridge.browser ?? null) : null
}

/** A pane window (PAN-6387) never hosts guests: DesktopWebviewHost is mounted only by the dashboard route. */
function isPaneWindowLocation(): boolean {
  return typeof window !== 'undefined' && window.location.pathname === '/popout/pane'
}

/**
 * True in the desktop app when native browser tabs can be shown here. A pane
 * window streams its Browser tab with frames instead (PAN-6404 D6).
 */
export function isNativeBrowserHost(): boolean {
  return desktopBrowserBridge() !== null && !isPaneWindowLocation()
}

/** PAN-6050 D-13: the desktop's preview tunnel, only when this dashboard is a remote machine's. */
export function previewTunnelBridge(): { open(tabId: string, url: string): void } | null {
  if (typeof window === 'undefined') return null
  const bridge = window.overdeckBridge
  return bridge?.isDesktopApp() === true && bridge.previewTunnel?.available === true ? bridge.previewTunnel : null
}

const LOOPBACK_HOST = /^(?:localhost|.+\.localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0|\[::\])$/i

/** Whether Open on this computer applies to the page: http(s) on a loopback host. */
export function isLoopbackPageUrl(url: string | null | undefined): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && LOOPBACK_HOST.test(parsed.hostname.replace(/\.$/, ''))
  } catch {
    return false
  }
}

/** PAN-6050 WI-19: the desktop's port forwards, only on a remote machine's dashboard. */
export function portForwardsBridge() {
  if (typeof window === 'undefined') return null
  const bridge = window.overdeckBridge
  const tunnel = bridge?.isDesktopApp() === true && bridge.previewTunnel?.available === true ? bridge.previewTunnel : null
  if (!tunnel?.listForwards || !tunnel.forward || !tunnel.stopForward || !tunnel.onForwardsChanged) return null
  return { list: tunnel.listForwards, forward: tunnel.forward, stop: tunnel.stopForward, onChange: tunnel.onForwardsChanged }
}
