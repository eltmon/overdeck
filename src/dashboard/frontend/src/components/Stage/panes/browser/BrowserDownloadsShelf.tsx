/**
 * The downloads shelf (PAN-6039 WI-28, FR-11, SPEC pane.downloads): the tab's downloads, newest
 * last, each with its state ("Downloading…", its size, "Cancelled", or why it failed) and its
 * actions: Cancel while in progress; for a finished file, Save to this device (the viewer's own
 * download of the server's file) and Show in folder (on the server's machine); Dismiss hides the
 * row here. A new download opens the shelf (useBrowserChrome).
 */
import { Download, X } from 'lucide-react'
import { useState } from 'react'

import { browserDownloadPath, cancelBrowserDownload, revealBrowserDownload } from '../../../../lib/browserTabsApi'
import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserDownloadsShelf.module.css'
import paneStyles from './BrowserPane.module.css'

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

export function BrowserDownloadsShelf() {
  const { tabId, downloads, actions } = useBrowserChromeContext()
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const rows = downloads.filter((item) => !dismissed.has(item.id))
  const attempt = (work: Promise<void>) => void work.catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))

  return (
    <section className={styles.shelf} aria-label="Downloads">
      <header className={styles.head}>
        <span className={styles.title}>Downloads</span>
        {error ? (
          <span className={styles.failure} role="alert">
            {error}
          </span>
        ) : null}
        <span className={styles.spacer} />
        <button type="button" className={paneStyles.iconButton} aria-label="Close downloads" title="Close" onClick={actions.toggleDownloads}>
          <X size={14} aria-hidden="true" />
        </button>
      </header>
      {rows.length === 0 ? <p className={styles.empty}>Downloads from this tab appear here.</p> : null}
      <ul className={styles.list}>
        {rows.map((item) => (
          <li key={item.id} className={styles.row}>
            <Download size={14} className={styles.icon} aria-hidden="true" />
            <span className={styles.name} title={item.fileName}>
              {item.fileName}
            </span>
            <span className={item.state === 'failed' ? styles.failure : styles.state}>
              {item.state === 'inProgress'
                ? 'Downloading…'
                : item.state === 'completed'
                  ? formatBytes(item.sizeBytes ?? 0)
                  : item.state === 'cancelled'
                    ? 'Cancelled'
                    : (item.error ?? 'Failed')}
            </span>
            {item.state === 'inProgress' && tabId ? (
              <button type="button" className={styles.action} onClick={() => attempt(cancelBrowserDownload(tabId, item.id))}>
                Cancel
              </button>
            ) : null}
            {item.state === 'completed' && tabId ? (
              <>
                <a className={styles.action} href={browserDownloadPath(tabId, item.id)} download={item.fileName}>
                  Save to this device
                </a>
                <button type="button" className={styles.action} onClick={() => attempt(revealBrowserDownload(tabId, item.id))}>
                  Show in folder
                </button>
              </>
            ) : null}
            <button
              type="button"
              className={styles.dismiss}
              aria-label={`Dismiss ${item.fileName}`}
              title="Dismiss"
              onClick={() => setDismissed((current) => new Set([...current, item.id]))}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
