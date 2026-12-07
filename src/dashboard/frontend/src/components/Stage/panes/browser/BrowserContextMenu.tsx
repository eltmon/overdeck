/**
 * The page context menu (PAN-6039 WI-29, FR-9, ORCA-51): drawn at the right-click the page did not
 * handle (the host's `contextMenu` output), with sections by target — editing (Undo, Redo, Cut,
 * Copy, Paste, Paste as plain text, Select all), selected text (Copy), a link (Open in new tab,
 * Open in system browser, Copy link address), an image (Save image, Copy image, Copy image
 * address) — then Back, Forward, Reload, Open page in system browser, Copy page URL and Inspect
 * (PAN-6049: opens DevTools on the right-clicked element). Paste reads this viewer's clipboard; a
 * refusal says so. PAN-6048 §5.12: items extensions added come after a separator; an extension
 * with more than one item gets one submenu named after it.
 * refusal says so. PAN-6050 (D-16): on a native desktop tab a misspelled word adds a first group
 * with up to five suggestions (or a disabled "No suggestions") and Add to dictionary; a streamed
 * tab has no spelling (headless Chromium reports none).
 */
import { BROWSER_STREAM_TEXT_LIMIT, type BrowserExtensionMenuItem } from '@overdeck/contracts'
import { useEffect, useState, type ReactNode } from 'react'

import { MenuItemButton, MenuSeparator, MenuSurface } from '../../../shared/ContextMenu'
import { desktopBrowserBridge } from '../../../../lib/desktopBrowserBridge'
import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserContextMenu.module.css'
import { useNativeSpellingStore } from './native/nativeSpellingStore'

export const CLIPBOARD_BLOCKED = 'Your browser blocked clipboard access'
const NOTICE_MS = 5_000

/** A row that opens its items to the right (an extension, or an item with children). */
function ExtensionSubmenu({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={styles.submenuRow} onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <MenuItemButton aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label} ›
      </MenuItemButton>
      {open ? (
        <MenuSurface className={styles.submenu} aria-label={label} autoFocus={false} onClose={() => setOpen(false)}>
          {children}
        </MenuSurface>
      ) : null}
    </div>
  )
}

/** The extension section: per extension, its items (a submenu when it has more than one). */
function extensionSection(
  items: readonly BrowserExtensionMenuItem[],
  nameOf: (extensionId: string) => string,
  run: (item: BrowserExtensionMenuItem) => void,
): ReactNode[] {
  const byExtension = new Map<string, BrowserExtensionMenuItem[]>()
  for (const item of items) byExtension.set(item.extensionId, [...(byExtension.get(item.extensionId) ?? []), item])
  const render = (group: readonly BrowserExtensionMenuItem[], parentId: string | null): ReactNode[] =>
    group
      .filter((item) => item.parentId === parentId)
      .map((item) => {
        const key = `${item.extensionId}:${item.itemId}`
        if (item.type === 'separator') return <MenuSeparator key={key} />
        const children = render(group, item.itemId)
        if (children.length > 0) {
          return (
            <ExtensionSubmenu key={key} label={item.title}>
              {children}
            </ExtensionSubmenu>
          )
        }
        const role = item.type === 'checkbox' ? 'menuitemcheckbox' : item.type === 'radio' ? 'menuitemradio' : 'menuitem'
        return (
          <MenuItemButton
            key={key}
            role={role}
            aria-checked={role === 'menuitem' ? undefined : item.checked}
            disabled={!item.enabled}
            onClick={() => run(item)}
          >
            {role === 'menuitem' ? null : <span className={styles.check}>{item.checked ? '✓' : ''}</span>}
            {item.title}
          </MenuItemButton>
        )
      })
  return [...byExtension.entries()].map(([extensionId, group]) => {
    const rows = render(group, null)
    return rows.length > 1 ? (
      <ExtensionSubmenu key={extensionId} label={nameOf(extensionId)}>
        {rows}
      </ExtensionSubmenu>
    ) : (
      rows
    )
  })
}

export function BrowserContextMenu() {
  const { ui, snapshot, send, actions, tabId, extensionToolbar } = useBrowserChromeContext()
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
    if (menu.extensionItems && menu.extensionItems.length > 0) {
      const nameOf = (extensionId: string) => extensionToolbar?.items.find((entry) => entry.extensionId === extensionId)?.name ?? extensionId
      sections.push(
        extensionSection(menu.extensionItems, nameOf, (entry) => {
          send({ type: 'extensionMenuAction', menuId: menu.id, extensionId: entry.extensionId, itemId: entry.itemId })
          close()
        }),
      )
    }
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
