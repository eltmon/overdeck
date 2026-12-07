/**
 * The page context menu (PAN-6039 WI-29, FR-9, ORCA-51): drawn at the right-click the page did not
 * handle (the host's `contextMenu` output), with sections by target — editing (Undo, Redo, Cut,
 * Copy, Paste, Paste as plain text, Select all), selected text (Copy), a link (Open in new tab,
 * Open in system browser, Copy link address), an image (Save image, Copy image, Copy image
 * address) — then Back, Forward, Reload, Open page in system browser, Copy page URL and Inspect
 * (PAN-6049: opens DevTools on the right-clicked element). Paste reads this viewer's clipboard; a
 * refusal says so. PAN-6050 (D-16): on a native desktop tab a misspelled word adds a first group
 * with up to five suggestions (or a disabled "No suggestions") and Add to dictionary; a streamed
 * tab has no spelling (headless Chromium reports none).
 */
import { BROWSER_STREAM_TEXT_LIMIT } from '@overdeck/contracts'
import { useEffect, useState, type ReactNode } from 'react'

import { MenuItemButton, MenuSeparator, MenuSurface } from '../../../shared/ContextMenu'
import { desktopBrowserBridge } from '../../../../lib/desktopBrowserBridge'
import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserContextMenu.module.css'
import { useNativeSpellingStore } from './native/nativeSpellingStore'

export const CLIPBOARD_BLOCKED = 'Your browser blocked clipboard access'
const NOTICE_MS = 5_000

export function BrowserContextMenu() {
  const { ui, snapshot, send, actions, tabId } = useBrowserChromeContext()
  const spelling = useNativeSpellingStore((state) => (tabId === null ? undefined : state.byTab[tabId]))
  const [notice, setNotice] = useState<string | null>(null)
  useEffect(() => {
    if (notice === null) return
    const timer = setTimeout(() => setNotice(null), NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])

  const menu = ui.contextMenu
  const pageUrl = snapshot && snapshot.navStatus._tag !== 'Idle' ? snapshot.navStatus.url : null
  const close = actions.closeContextMenu
  const item = (label: string, run: () => void, extra: { readonly disabled?: boolean; readonly title?: string } = {}): ReactNode => (
    <MenuItemButton
      key={label}
      disabled={extra.disabled}
      title={extra.title}
      onClick={() => {
        run()
        close()
      }}
    >
      {label}
    </MenuItemButton>
  )
  const copy = (text: string) => void navigator.clipboard.writeText(text).catch(() => setNotice(CLIPBOARD_BLOCKED))
  const paste = (plain: boolean) =>
    void navigator.clipboard.readText().then(
      (text) => {
        if (text === '') return
        if (plain) send({ type: 'text', text: text.slice(0, BROWSER_STREAM_TEXT_LIMIT) })
        else send({ type: 'paste', text })
      },
      () => setNotice(CLIPBOARD_BLOCKED),
    )

  const sections: ReactNode[][] = []
  // D-16: a native tab's misspelled word comes first.
  const word = snapshot?.render === 'desktop' && tabId !== null ? spelling?.misspelledWord : undefined
  if (menu && word) {
    const choose = (action: 'replace' | 'addToDictionary', text: string) => desktopBrowserBridge()?.chooseSpelling?.(tabId!, action, text)
    const suggestions = spelling!.suggestions.slice(0, 5)
    sections.push([
      ...(suggestions.length > 0
        ? suggestions.map((suggestion) => item(suggestion, () => choose('replace', suggestion)))
        : [item('No suggestions', () => undefined, { disabled: true })]),
      item('Add to dictionary', () => choose('addToDictionary', word)),
    ])
  }
  if (menu) {
    if (menu.editable) {
      sections.push([
        item('Undo', () => send({ type: 'editCommand', command: 'undo' })),
        item('Redo', () => send({ type: 'editCommand', command: 'redo' })),
        item('Cut', () => send({ type: 'editCommand', command: 'cut' })),
        item('Copy', () => send({ type: 'editCommand', command: 'copy' })),
        item('Paste', () => paste(false)),
        item('Paste as plain text', () => paste(true)),
        item('Select all', () => send({ type: 'editCommand', command: 'selectAll' })),
      ])
    } else if (menu.selectionText !== '') {
      sections.push([item('Copy', () => send({ type: 'editCommand', command: 'copy' }))])
    }
    if (menu.linkUrl) {
      const link = menu.linkUrl
      sections.push([
        item('Open link in new tab', () => actions.newTab(link, { background: true })),
        item('Open link in system browser', () => actions.openInSystemBrowser(link)),
        item('Copy link address', () => copy(link)),
      ])
    }
    if (menu.imageUrl) {
      const image = menu.imageUrl
      sections.push([
        item('Save image', () => send({ type: 'contextAction', menuId: menu.id, action: 'saveImage' })),
        item('Copy image', () => send({ type: 'contextAction', menuId: menu.id, action: 'copyImage' })),
        item('Copy image address', () => copy(image)),
      ])
    }
    sections.push([
      item('Back', actions.back, { disabled: !snapshot?.canGoBack }),
      item('Forward', actions.forward, { disabled: !snapshot?.canGoForward }),
      item('Reload', () => actions.reload()),
    ])
    sections.push([
      item('Open page in system browser', () => actions.openInSystemBrowser(), { disabled: pageUrl === null }),
      item('Copy page URL', () => pageUrl && copy(pageUrl), { disabled: pageUrl === null }),
      item('Inspect', () => actions.inspect(menu.id)),
    ])
  }

  return (
    <>
      {menu ? (
        <>
          <div className={styles.backdrop} onPointerDown={close} onContextMenu={(event) => event.preventDefault()} />
          <MenuSurface
            className={styles.menu}
            style={{ left: menu.anchor?.left ?? menu.x, top: menu.anchor?.top ?? menu.y }}
            onClose={close}
            aria-label="Page menu"
          >
            {sections.flatMap((section, index) => (index === 0 ? section : [<MenuSeparator key={`sep-${index}`} />, ...section]))}
          </MenuSurface>
        </>
      ) : null}
      {notice ? (
        <div className={styles.notice} role="alert">
          {notice}
        </div>
      ) : null}
    </>
  )
}
