/**
 * The store bar (PAN-6048 §5.13, §6): above the page on a Chrome Web Store detail page,
 * `Add this extension to Overdeck` with `Add to Overdeck`, or `Installed in Overdeck`.
 */
import { useState } from 'react'

import { useBrowserChromeContext } from '../browserChromeContext'
import styles from './BrowserExtensions.module.css'
import { ExtensionInstallDialog } from './ExtensionInstallDialog'

export function BrowserExtensionStoreBar() {
  const { extensionStoreOffer, snapshot } = useBrowserChromeContext()
  const [adding, setAdding] = useState<string | null>(null)
  if (extensionStoreOffer === null) return null
  return (
    <div className={styles.storeBar} role="region" aria-label="Chrome Web Store">
      {extensionStoreOffer.installed ? (
        <span>Installed in Overdeck</span>
      ) : (
        <>
          <span>Add this extension to Overdeck</span>
          <button type="button" className={styles.button} onClick={() => setAdding(extensionStoreOffer.extensionId)}>
            Add to Overdeck
          </button>
        </>
      )}
      {adding !== null ? <ExtensionInstallDialog extensionId={adding} profileId={snapshot?.profileId ?? 'default'} onClose={() => setAdding(null)} /> : null}
    </div>
  )
}
