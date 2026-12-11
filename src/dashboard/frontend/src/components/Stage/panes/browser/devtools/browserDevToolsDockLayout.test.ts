import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BROWSER_DEVTOOLS_DOCK_STORAGE_KEY,
  DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT,
  normalizeBrowserDevToolsDockLayout,
  readDevToolsDockLayout,
  writeDevToolsDockLayout,
} from './browserDevToolsDockLayout'

// PAN-6049 WI-8: the dock layout (Orca port) and its stored preference.

afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.removeItem(BROWSER_DEVTOOLS_DOCK_STORAGE_KEY)
})

describe('normalizeBrowserDevToolsDockLayout', () => {
  it('fills defaults and clamps fractions to 15–85 %', () => {
    expect(normalizeBrowserDevToolsDockLayout(null)).toEqual(DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT)
    expect(DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT).toEqual({ side: 'bottom', bottomFraction: 0.4, rightFraction: 0.45 })
    expect(normalizeBrowserDevToolsDockLayout({ side: 'right', rightFraction: 2 })).toEqual({
      side: 'right',
      bottomFraction: 0.4,
      rightFraction: 0.85,
    })
    expect(normalizeBrowserDevToolsDockLayout({ side: 'left', bottomFraction: 0.01 })).toMatchObject({ side: 'bottom', bottomFraction: 0.15 })
  })
})

describe('dock layout storage', () => {
  it('round-trips the layout through localStorage', () => {
    expect(readDevToolsDockLayout()).toEqual(DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT)
    writeDevToolsDockLayout({ side: 'right', bottomFraction: 0.3, rightFraction: 0.5 })
    expect(JSON.parse(window.localStorage.getItem(BROWSER_DEVTOOLS_DOCK_STORAGE_KEY) ?? 'null')).toEqual({
      side: 'right',
      bottomFraction: 0.3,
      rightFraction: 0.5,
    })
    expect(readDevToolsDockLayout()).toEqual({ side: 'right', bottomFraction: 0.3, rightFraction: 0.5 })
  })

  it('falls back to the default for unreadable JSON and tolerates a throwing localStorage', () => {
    window.localStorage.setItem(BROWSER_DEVTOOLS_DOCK_STORAGE_KEY, '{not json')
    expect(readDevToolsDockLayout()).toEqual(DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    expect(writeDevToolsDockLayout({ side: 'right', bottomFraction: 0.4, rightFraction: 9 })).toEqual({
      side: 'right',
      bottomFraction: 0.4,
      rightFraction: 0.85,
    })
  })
})
