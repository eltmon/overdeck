// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/renderer/src/components/browser-pane/assemble-chrome/feedback/BrowserPasskeyRequestBanner.tsx @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: structure only: the approved pane.passkey-banner, shown on every OS.
/**
 * The passkey banner (PAN-6046 PRD §5.10, D-12, D-16, SPEC `pane.passkey-banner`): while the page
 * waits on a passkey or security key, every viewer sees "<host> is waiting for a passkey." with the
 * line for the server's OS. Cancel rejects the page's request (its own "user cancelled" path);
 * Open in system browser opens the page, or the requesting origin, in this viewer's own browser and
 * leaves the request alone (Orca). A strip above the stream body, not inside the stream overlay.
 */
import {
  browserPasskeyPlatformLine,
  formatBrowserPasskeyOriginLabel,
  resolveBrowserPasskeyExternalUrl,
} from '@overdeck/contracts'
import { KeyRound } from 'lucide-react'

import paneStyles from '../BrowserPane.module.css'
import type { BrowserCredentials } from './useBrowserCredentials'
import styles from './BrowserCredentials.module.css'

export interface BrowserPasskeyBannerProps {
  readonly credentials: BrowserCredentials
  /** The tab's top-level URL. */
  readonly pageUrl: string
  /** Opens a URL in the viewer's browser; tests inject a spy. */
  readonly openWindow?: (url: string) => void
}

const openInSystemBrowser = (url: string) => void window.open(url, '_blank', 'noopener')

export function BrowserPasskeyBanner({ credentials, pageUrl, openWindow = openInSystemBrowser }: BrowserPasskeyBannerProps) {
  const request = credentials.passkey
  if (!request) return null
  const host = formatBrowserPasskeyOriginLabel(request.origin) ?? 'This page'
  return (
    <div className={styles.passkeyBanner} role="status">
      <KeyRound size={15} aria-hidden="true" className={styles.passkeyIcon} />
      <span className={styles.passkeyText}>
        <span className={styles.mono}>{host}</span> is waiting for a passkey. {browserPasskeyPlatformLine(request.platform, request.desktop)}
      </span>
      <button
        type="button"
        className={paneStyles.textButton}
        disabled={!credentials.isController}
        title={credentials.isController ? undefined : 'Take control of the tab to cancel'}
        onClick={() => credentials.send({ type: 'passkeyCancel', requestId: request.requestId })}
      >
        Cancel
      </button>
      <button type="button" className={paneStyles.textButton} onClick={() => openWindow(resolveBrowserPasskeyExternalUrl(pageUrl, request.origin))}>
        Open in system browser
      </button>
    </div>
  )
}
