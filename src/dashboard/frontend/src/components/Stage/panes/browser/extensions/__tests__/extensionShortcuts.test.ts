import { describe, expect, it } from 'vitest'

import { chromeShortcutToSpec } from '../extensionShortcuts'

// PAN-6048 D-23: Chrome's command shortcuts as shortcut-registry specs.

describe('chromeShortcutToSpec', () => {
  it('reads the Linux and Windows form', () => {
    expect(chromeShortcutToSpec('Ctrl+Shift+Y')).toBe('Ctrl+Shift+Y')
    expect(chromeShortcutToSpec('Alt+Shift+Comma')).toBe('Alt+Shift+,')
    expect(chromeShortcutToSpec('Ctrl+Up')).toBe('Ctrl+ArrowUp')
  })

  it('reads the macOS symbol form', () => {
    expect(chromeShortcutToSpec('⇧⌘Y')).toBe('Meta+Shift+Y')
    expect(chromeShortcutToSpec('⌃⌥P')).toBe('Ctrl+Alt+P')
  })

  it('drops shortcuts Chrome keeps and ones it cannot match', () => {
    expect(chromeShortcutToSpec('Ctrl+T')).toBeNull()
    expect(chromeShortcutToSpec('Ctrl+Shift+N')).toBeNull()
    expect(chromeShortcutToSpec('Shift+Y')).toBeNull()
    expect(chromeShortcutToSpec('Ctrl+MediaPlayPause')).toBeNull()
    expect(chromeShortcutToSpec('')).toBeNull()
  })
})
