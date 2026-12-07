/**
 * The browser pane's keyboard shortcuts (PAN-6039, FR-21, D-12). PAN-6048 (D-23) adds each
 * enabled extension's declared command shortcuts, which send `extensionCommand` (hidden from the
 * ? sheet; the Extensions menu lists them).
 */
import { useEffect } from 'react'

import { registerShortcut, type ShortcutDef } from '../../../../lib/shortcuts/registry'
import type { BrowserChromeContextValue } from './browserChromeContext'
import { chromeShortcutToSpec } from './extensions/extensionShortcuts'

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

  return [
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
}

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
}
