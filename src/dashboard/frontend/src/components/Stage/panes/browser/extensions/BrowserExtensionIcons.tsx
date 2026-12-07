/**
 * The pinned extension icons on the pane toolbar (PAN-6048 §6, D-17): 16 px, `title` = the action
 * title, badge text (at most 4 characters) on the badge colour; a disabled action is dimmed and
 * ignores clicks. A click is the toolbar click (`extensionAction`).
 */
import type { BrowserExtensionToolbarItem } from '@overdeck/contracts'
import { useState } from 'react'

import { useBrowserChromeContext } from '../browserChromeContext'
import paneStyles from '../BrowserPane.module.css'
import styles from './BrowserExtensions.module.css'

/** An extension's image, or its initial in a box when it has none or the image does not load. */
export function ExtensionImage({ src, name, className }: { readonly src: string | null; readonly name: string; readonly className?: string }) {
  const [failed, setFailed] = useState<string | null>(null)
  if (src === null || failed === src) {
    return (
      <span className={`${styles.initial} ${className ?? ''}`} aria-hidden="true">
        {name.slice(0, 1).toUpperCase()}
      </span>
    )
  }
  return <img src={src} alt="" className={className} onError={() => setFailed(src)} />
}

export function ExtensionIcon({ item }: { readonly item: BrowserExtensionToolbarItem }) {
  return (
    <span className={styles.icon}>
      <ExtensionImage src={item.iconUrl} name={item.name} />
      {item.badgeText !== '' ? (
        <span className={styles.badge} style={item.badgeColor ? { background: item.badgeColor } : undefined}>
          {item.badgeText.slice(0, 4)}
        </span>
      ) : null}
    </span>
  )
}

export function BrowserExtensionIcons() {
  const { extensionToolbar, canOperate, send } = useBrowserChromeContext()
  if (!extensionToolbar || extensionToolbar.state !== 'loaded') return null
  return (
    <>
      {extensionToolbar.items
        .filter((item) => item.pinned)
        .map((item) => (
          <button
            key={item.extensionId}
            type="button"
            data-extension-anchor={item.extensionId}
            className={`${paneStyles.iconButton} ${item.enabled ? '' : styles.dimmed}`}
            title={item.title}
            aria-label={item.title}
            disabled={!canOperate || !item.enabled}
            onClick={() => send({ type: 'extensionAction', extensionId: item.extensionId })}
          >
            <ExtensionIcon item={item} />
          </button>
        ))}
    </>
  )
}
