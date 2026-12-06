// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/browser/guest-lifecycle/browser-guest-discard-protection.ts @ fff4828f226
// Adapted (PAN-6037): the protection result type, its reasons and the free-request types are kept;
// Orca's renderer IPC channels and BrowserGuestDiscardApi are Electron-only and dropped. The
// host's CDP probes (main-frame POST, form edits, unmuted audio, PDF) produce these results.

export type BrowserGuestDiscardProtection = {
  webContentsId: number
  protection: 'discardable' | 'protected' | 'unknown' | 'gone'
  reason:
    | 'clean'
    | 'edits'
    | 'post'
    | 'audio'
    | 'frames'
    | 'capture'
    | 'observer'
    | 'gone'
    | 'held'
    | 'debugger'
    | 'devtools'
    | 'picture-in-picture'
    | 'pdf'
    | 'url'
    | 'notifications'
    | 'background-activity'
    /** Overdeck: a later pillar protected the tab through the host's `protect` seam. */
    | 'agent'
}

export type BrowserGuestDiscardProtectionChange = BrowserGuestDiscardProtection & {
  browserPageId: string
}

export type BrowserGuestIdleDiscardToken = {
  rendererId: number
  generation: number
  /** Which request of this visibility episode; a late acknowledgment must not settle a newer one. */
  attempt?: number
}
export type BrowserGuestVisibilityReport = {
  browserPageId: string
  webContentsId: number
  generation: number
  visible: boolean | null
}
export type BrowserGuestIdleDiscardRequest = BrowserGuestVisibilityReport & {
  policyToken: BrowserGuestIdleDiscardToken
}
