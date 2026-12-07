/**
 * The pane's `Extensions` button (Lucide `Puzzle`) and its menu (PAN-6048 §6): one row per
 * extension on in this tab's profile (icon, name, `Pin`/`Unpin`, and `⋯` with `Options`,
 * `Open side panel`, `Keyboard shortcuts` and `Manage extensions`), then `Add from Chrome Web
 * Store…` and `Manage extensions`. A partition where extensions do not run shows its message
 * instead. After the first install a one-time hint points at the button until `Got it` or the
 * first time the menu opens; it hides while a popup or side panel is open. The open action popup
 * floats from this button's root, under its pinned icon or under the button.
 */
import type { BrowserExtensionToolbarItem } from '@overdeck/contracts'
import { MoreHorizontal, Pin, PinOff, Puzzle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { openSettingsSection } from '../../../../../lib/settingsSection'
import { MenuItemButton, MenuSeparator, MenuSurface } from '../../../../shared/ContextMenu'
import { useBrowserChromeContext } from '../browserChromeContext'
import paneStyles from '../BrowserPane.module.css'
import styles from './BrowserExtensions.module.css'
import { ExtensionIcon } from './BrowserExtensionIcons'
import { BrowserExtensionPopup } from './BrowserExtensionPopup'
import { useExtensionDialogs } from './extensionDialogStore'
import { RESERVED_EXTENSION_SHORTCUT } from './extensionShortcuts'

export const EXTENSIONS_HINT_KEY = 'overdeck.browser.extensionsHintSeen'
export const EMPTY_EXTENSIONS_MESSAGE = 'No extensions in this profile.'

function hintSeen(): boolean {
  try {
    return localStorage.getItem(EXTENSIONS_HINT_KEY) === '1'
  } catch {
    return true
  }
}

function ExtensionRow({ item, onClose }: { readonly item: BrowserExtensionToolbarItem; readonly onClose: () => void }) {
  const { send, canOperate } = useBrowserChromeContext()
  const [more, setMore] = useState(false)
  const [shortcuts, setShortcuts] = useState(false)
  const run = (action: () => void) => () => {
    action()
    onClose()
  }
  return (
    <div>
      <div className={styles.row}>
        <ExtensionIcon item={item} />
        <button
          type="button"
          className={styles.rowName}
          disabled={!canOperate || !item.enabled}
          title={item.title}
          onClick={run(() => send({ type: 'extensionAction', extensionId: item.extensionId }))}
        >
          {item.name}
        </button>
        <button
          type="button"
          className={paneStyles.iconButton}
          aria-label={item.pinned ? 'Unpin' : 'Pin'}
          title={item.pinned ? 'Unpin' : 'Pin'}
          onClick={() => send({ type: 'extensionPin', extensionId: item.extensionId, pinned: !item.pinned })}
        >
          {item.pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
        </button>
        <button type="button" className={paneStyles.iconButton} aria-label={`More for ${item.name}`} aria-expanded={more} onClick={() => setMore(!more)}>
          <MoreHorizontal size={14} aria-hidden="true" />
        </button>
      </div>
      {more ? (
        <div className={styles.submenu}>
          {item.options ? <MenuItemButton onClick={run(() => send({ type: 'extensionOptions', extensionId: item.extensionId }))}>Options</MenuItemButton> : null}
          {item.sidePanel ? (
            <MenuItemButton onClick={run(() => send({ type: 'extensionSidePanel', extensionId: item.extensionId, open: true }))}>Open side panel</MenuItemButton>
          ) : null}
          <MenuItemButton aria-expanded={shortcuts} onClick={() => setShortcuts(!shortcuts)}>
            Keyboard shortcuts
          </MenuItemButton>
          {shortcuts ? (
            <div className={styles.message}>
              {item.commands.length === 0
                ? 'No shortcuts.'
                : item.commands.map((command) => (
                    <div key={command.name}>
                      {command.description || command.name}:{' '}
                      {command.shortcut === null ? 'not set' : RESERVED_EXTENSION_SHORTCUT.test(command.shortcut) ? 'Not available in a browser tab' : command.shortcut}
                    </div>
                  ))}
            </div>
          ) : null}
          <MenuItemButton onClick={run(() => openSettingsSection('browser-extensions'))}>Manage extensions</MenuItemButton>
        </div>
      ) : null}
    </div>
  )
}

export function BrowserExtensionsButton() {
  const { extensionToolbar, extensionSurfaces, snapshot, tabId } = useBrowserChromeContext()
  const [open, setOpen] = useState(false)
  // The hint shows once extensions exist, until `Got it` stores that it was seen.
  const [hintDismissed, setHintDismissed] = useState(hintSeen)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const items = extensionToolbar?.state === 'loaded' ? extensionToolbar.items : []
  const hasItems = items.length > 0
  const hint = hasItems && !hintDismissed

  useEffect(() => {
    if (!open) return
    const onDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [open])

  const dismissHint = () => {
    setHintDismissed(true)
    try {
      localStorage.setItem(EXTENSIONS_HINT_KEY, '1')
    } catch {
      // Private mode: the hint shows again next time.
    }
  }
  const close = () => setOpen(false)
  const message =
    extensionToolbar === null ? null : extensionToolbar.state === 'loaded' ? (hasItems ? null : EMPTY_EXTENSIONS_MESSAGE) : extensionToolbar.message
  return (
    <div ref={rootRef} className={styles.root}>
      <button
        type="button"
        className={paneStyles.iconButton}
        aria-label="Extensions"
        title="Extensions"
        aria-expanded={open}
        onClick={() => {
          // Opening the menu is finding it: the hint has done its job.
          if (hint) dismissHint()
          setOpen(!open)
        }}
      >
        <Puzzle size={15} aria-hidden="true" />
      </button>
      {hint && !open && !extensionSurfaces.popup && !extensionSurfaces.sidePanel ? (
        <div className={styles.hint} role="dialog" aria-label="Extensions hint">
          <p>Your extensions live here. Pin one to keep it on the toolbar.</p>
          <button type="button" className={styles.button} onClick={dismissHint}>
            Got it
          </button>
        </div>
      ) : null}
      {open ? (
        <MenuSurface className={styles.menu} aria-label="Extensions" onClose={close} autoFocus={false}>
          {message !== null ? <p className={styles.message}>{message}</p> : null}
          {items.map((item) => (
            <ExtensionRow key={item.extensionId} item={item} onClose={close} />
          ))}
          <MenuSeparator />
          <MenuItemButton
            onClick={() => {
              useExtensionDialogs.getState().openAdd(snapshot?.profileId ?? 'default')
              close()
            }}
          >
            Add from Chrome Web Store…
          </MenuItemButton>
          <MenuItemButton
            onClick={() => {
              openSettingsSection('browser-extensions')
              close()
            }}
          >
            Manage extensions
          </MenuItemButton>
        </MenuSurface>
      ) : null}
      {extensionSurfaces.popup ? <BrowserExtensionPopup key={extensionSurfaces.popup.surfaceId} tabId={tabId} surface={extensionSurfaces.popup} /> : null}
    </div>
  )
}
