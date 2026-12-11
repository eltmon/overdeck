/**
 * The browser pane's keyboard shortcuts (PAN-6039, FR-21, D-12). PAN-6048 (D-23) adds each
 * enabled extension's declared command shortcuts, which send `extensionCommand` (hidden from the
 * ? sheet; the Extensions menu lists them).
 *
 * PAN-6050 (P14 D-14, T3-13): in the desktop app the pane also binds the original browser
 * shortcuts (Cmd/Ctrl-T, -W, -Shift-T, -L, -R, -Shift-R), which a browser tab of the dashboard
 * never receives. A native tab's guest takes keys before the dashboard does, so the pane publishes
 * every browser shortcut to desktop main (`setForwardedShortcuts`); a focused guest sends one back
 * as the menu action `browser-shortcut:<id>`, and the pane whose native tab that guest shows runs
 * it. Find and zoom are page-first: the guest forwards them only when the page left them unhandled.
 */
import { useEffect } from 'react'

import { desktopBrowserBridge } from '../../../../lib/desktopBrowserBridge'
import { registerShortcut, type ShortcutDef } from '../../../../lib/shortcuts/registry'
import type { BrowserChromeContextValue } from './browserChromeContext'
import { chromeShortcutToSpec } from './extensions/extensionShortcuts'

/** A shortcut as a desktop guest matches it; `mod` is Cmd on macOS and Ctrl elsewhere. */
export interface ForwardedBrowserShortcut {
  readonly id: string
  readonly key: string
  readonly mod: boolean
  readonly ctrl?: boolean
  readonly shift: boolean
  readonly alt: boolean
  readonly pageFirst?: boolean
}

const isMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
const isDesktopApp = () => typeof window !== 'undefined' && window.overdeckBridge?.isDesktopApp() === true

/** What each forwarded shortcut does on this pane. */
function browserActions(ctx: BrowserChromeContextValue): Readonly<Record<string, () => void>> {
  return {
    'new-tab': () => ctx.actions.newTab(),
    'close-tab': () => {
      if (ctx.tabId) ctx.actions.closeTab(ctx.tabId)
    },
    'reopen-tab': () => ctx.actions.reopenClosedTab(),
    'focus-address': () => ctx.actions.focusOmnibox(),
    reload: () => ctx.actions.reload(),
    'hard-reload': () => ctx.actions.reload(true),
    find: () => ctx.actions.openPanel('find'),
    'zoom-in': () => ctx.actions.zoom('in'),
    'zoom-out': () => ctx.actions.zoom('out'),
    'zoom-reset': () => ctx.actions.zoom('reset'),
  }
}

/** The shortcuts a focused desktop guest hands back to the pane (D-14). */
export function forwardedBrowserShortcuts(mac: boolean): readonly ForwardedBrowserShortcut[] {
  const original = (id: string, key: string, shift = false): ForwardedBrowserShortcut => ({ id, key, mod: true, shift, alt: false })
  const alternative = (id: string, key: string, shift = false): ForwardedBrowserShortcut => ({ id, key, mod: false, ctrl: true, shift, alt: true })
  return [
    original('new-tab', 't'),
    original('close-tab', 'w'),
    original('reopen-tab', 't', true),
    original('focus-address', 'l'),
    original('reload', 'r'),
    original('hard-reload', 'r', true),
    alternative('new-tab', mac ? 't' : 'n'),
    alternative('close-tab', 'w'),
    alternative('reopen-tab', 't', true),
    alternative('focus-address', 'l'),
    alternative('reload', 'r'),
    alternative('hard-reload', 'r', true),
    { ...original('find', 'f'), pageFirst: true },
    { ...original('zoom-in', '='), pageFirst: true },
    { ...original('zoom-out', '-'), pageFirst: true },
    { ...original('zoom-reset', '0'), pageFirst: true },
  ]
}

function browserShortcuts(ctx: BrowserChromeContextValue): readonly ShortcutDef[] {
  const insideThisPane = (event: KeyboardEvent) =>
    event.target instanceof Element && event.target.closest('[data-browser-pane]')?.getAttribute('data-browser-pane') === ctx.paneId
  const shortcut = (
    id: string,
    keys: ShortcutDef['keys'],
    label: string,
    group: ShortcutDef['group'],
    run: ShortcutDef['run'],
  ): ShortcutDef => ({ id, keys, label, group, run, scope: 'global', when: insideThisPane })
  const actions = browserActions(ctx)

  const shortcuts = [
    shortcut('browser.new-tab', { mac: 'Ctrl+Alt+T', other: 'Ctrl+Alt+N' }, 'New browser tab', 'Tabs', () => ctx.actions.newTab()),
    shortcut('browser.close-tab', { mac: 'Ctrl+Alt+W', other: 'Ctrl+Alt+W' }, 'Close browser tab', 'Tabs', () => {
      if (ctx.tabId) ctx.actions.closeTab(ctx.tabId)
    }),
    shortcut('browser.reopen-tab', { mac: 'Ctrl+Alt+Shift+T', other: 'Ctrl+Alt+Shift+T' }, 'Reopen closed browser tab', 'Tabs', () => ctx.actions.reopenClosedTab()),
    shortcut('browser.focus-address', { mac: 'Ctrl+Alt+L', other: 'Ctrl+Alt+L' }, 'Focus browser address', 'Navigation', () => ctx.actions.focusOmnibox()),
    shortcut('browser.reload', { mac: 'Ctrl+Alt+R', other: 'Ctrl+Alt+R' }, 'Reload browser page', 'Navigation', () => ctx.actions.reload()),
    shortcut('browser.hard-reload', { mac: 'Ctrl+Alt+Shift+R', other: 'Ctrl+Alt+Shift+R' }, 'Hard reload browser page', 'Navigation', () => ctx.actions.reload(true)),
    shortcut('browser.back', { mac: 'Meta+[', other: 'Alt+ArrowLeft' }, 'Browser back', 'Navigation', () => ctx.actions.back()),
    shortcut('browser.forward', { mac: 'Meta+]', other: 'Alt+ArrowRight' }, 'Browser forward', 'Navigation', () => ctx.actions.forward()),
    ...extensionShortcuts(ctx, shortcut),
  ]
  // Chrome never delivers these to a page, so a dashboard in a browser tab cannot bind them.
  if (!isDesktopApp()) return shortcuts
  return [
    ...shortcuts,
    shortcut('browser.desktop.new-tab', { mac: 'Meta+T', other: 'Ctrl+T' }, 'New browser tab', 'Tabs', actions['new-tab']!),
    shortcut('browser.desktop.close-tab', { mac: 'Meta+W', other: 'Ctrl+W' }, 'Close browser tab', 'Tabs', actions['close-tab']!),
    shortcut('browser.desktop.reopen-tab', { mac: 'Meta+Shift+T', other: 'Ctrl+Shift+T' }, 'Reopen closed browser tab', 'Tabs', actions['reopen-tab']!),
    shortcut('browser.desktop.focus-address', { mac: 'Meta+L', other: 'Ctrl+L' }, 'Focus browser address', 'Navigation', actions['focus-address']!),
    shortcut('browser.desktop.reload', { mac: 'Meta+R', other: 'Ctrl+R' }, 'Reload browser page', 'Navigation', actions.reload!),
    shortcut('browser.desktop.hard-reload', { mac: 'Meta+Shift+R', other: 'Ctrl+Shift+R' }, 'Hard reload browser page', 'Navigation', actions['hard-reload']!),
  ]
}

/** The tab whose native guest has keyboard focus: the dashboard's focused element is its `<webview>`. */
const focusedNativeTab = () => (typeof document === 'undefined' ? null : document.activeElement?.getAttribute('data-native-tab') ?? null)

function extensionShortcuts(
  ctx: BrowserChromeContextValue,
  shortcut: (id: string, keys: ShortcutDef['keys'], label: string, group: ShortcutDef['group'], run: ShortcutDef['run']) => ShortcutDef,
): readonly ShortcutDef[] {
  if (ctx.extensionToolbar?.state !== 'loaded') return []
  return ctx.extensionToolbar.items.flatMap((item) =>
    item.commands.flatMap((command) => {
      const spec = command.shortcut === null ? null : chromeShortcutToSpec(command.shortcut)
      if (spec === null) return []
      const run = () => void ctx.send({ type: 'extensionCommand', extensionId: item.extensionId, command: command.name })
      return [{ ...shortcut(`browser.extension.${item.extensionId}.${command.name}`, { mac: spec, other: spec }, `${item.name}: ${command.description || command.name}`, 'General', run), hidden: true }]
    }),
  )
}

export function useBrowserShortcuts(ctx: BrowserChromeContextValue): void {
  useEffect(() => {
    const unregister = browserShortcuts(ctx).map(registerShortcut)
    return () => {
      for (const off of unregister) off()
    }
  }, [ctx])

  // D-14: a focused desktop guest forwards the pane's shortcuts back as menu actions.
  useEffect(() => {
    const bridge = window.overdeckBridge
    const native = desktopBrowserBridge()
    if (!bridge || !native) return
    native.setForwardedShortcuts?.(forwardedBrowserShortcuts(isMac()))
    const actions = browserActions(ctx)
    return bridge.onMenuAction((action) => {
      if (!action.startsWith('browser-shortcut:') || ctx.tabId === null || focusedNativeTab() !== ctx.tabId) return
      actions[action.slice('browser-shortcut:'.length)]?.()
    })
  }, [ctx])
}
