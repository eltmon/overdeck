/**
 * Settings → Browser → Desktop app → Forwarded ports (PAN-6050 WI-19, D-13, T3-39): in the
 * desktop app on a remote machine's dashboard, the remote ports forwarded to this computer, a
 * port field to forward another, and Stop for each. Elsewhere it says where forwarding works.
 */
import { useEffect, useState } from 'react'

import { portForwardsBridge } from '../../../lib/desktopBrowserBridge'

export const FORWARDS_UNAVAILABLE = 'Port forwarding works in the desktop app when it shows a remote machine.'
const BUTTON_CLASS = 'text-xs text-muted-foreground underline disabled:opacity-50'

export function ForwardedPortsList() {
  const [bridge] = useState(portForwardsBridge)
  const [forwards, setForwards] = useState<readonly DesktopPortForward[]>([])
  const [port, setPort] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!bridge) return
    let live = true
    void bridge.list().then((list) => {
      if (live) setForwards(list)
    })
    const off = bridge.onChange((list) => setForwards(list))
    return () => {
      live = false
      off()
    }
  }, [bridge])
  if (!bridge) return <p className="text-xs text-muted-foreground">{FORWARDS_UNAVAILABLE}</p>
  const forward = () => {
    const value = Number(port)
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      setMessage('Give a port from 1 to 65535.')
      return
    }
    setBusy(true)
    void bridge
      .forward(value)
      .then((answer) => {
        setMessage(answer.ok ? null : answer.message)
        if (answer.ok) setPort('')
      })
      .finally(() => setBusy(false))
  }
  return (
    <div data-forwarded-ports>
      <ul>
        {forwards.map((entry) => (
          <li key={entry.id} className="flex items-center justify-between gap-3 py-1" data-forward={entry.id}>
            <span className="font-mono-ui text-xs text-foreground">
              :{entry.remotePort} → localhost:{entry.localPort}
            </span>
            <button type="button" className={BUTTON_CLASS} onClick={() => bridge.stop(entry.id)}>
              Stop
            </button>
          </li>
        ))}
      </ul>
      {forwards.length === 0 ? <p className="text-xs text-muted-foreground">No ports are forwarded.</p> : null}
      <form
        className="flex items-center gap-2 mt-2"
        onSubmit={(event) => {
          event.preventDefault()
          forward()
        }}
      >
        <input
          aria-label="Remote port to forward"
          inputMode="numeric"
          className="h-8 w-24 rounded-md border border-border bg-background px-2.5 text-sm text-foreground"
          value={port}
          onChange={(event) => setPort(event.target.value)}
          placeholder="5173"
        />
        <button type="submit" className={BUTTON_CLASS} disabled={busy}>
          Forward a port
        </button>
      </form>
      {message ? <p className="text-xs text-destructive mt-1">{message}</p> : null}
    </div>
  )
}
