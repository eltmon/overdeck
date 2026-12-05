// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/renderer/src/components/browser-pane/host-guest/recovery/browser-system-resume.ts @ fff4828f226
// Adapted (PAN-6037): fed by the awake clock's system resume (awake-clock.ts `onSystemResume`)
// instead of Electron's `window.api.ui.onSystemResumed`.
import { onSystemResume } from './awake-clock.js'

const resumeListeners = new Set<() => void>()
let unsubscribeSystemResumed: (() => void) | null = null

function dispatchBrowserSystemResume(): void {
  for (const listener of resumeListeners) {
    try {
      listener()
    } catch (error) {
      console.error('[browser] system resume listener failed:', error)
    }
  }
}

export function subscribeBrowserSystemResume(listener: () => void): () => void {
  resumeListeners.add(listener)
  unsubscribeSystemResumed ??= onSystemResume(dispatchBrowserSystemResume)

  return () => {
    resumeListeners.delete(listener)
    if (resumeListeners.size === 0) {
      unsubscribeSystemResumed?.()
      unsubscribeSystemResumed = null
    }
  }
}
