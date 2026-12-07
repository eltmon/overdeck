// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/browser/devtools/browser-devtools-dock.ts @ 3a8da6b4e4c
/** Where docked DevTools sit and how much of the pane they take, per side. */
export type BrowserDevToolsDockLayout = {
  side: 'bottom' | 'right'
  bottomFraction: number
  rightFraction: number
}

export type BrowserDevToolsDockBounds = { x: number; y: number; width: number; height: number }

export const DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT: BrowserDevToolsDockLayout = {
  side: 'bottom',
  bottomFraction: 0.4,
  rightFraction: 0.45
}

/** Share of the pane DevTools take on their current side. */
export function browserDevToolsDockFraction(layout: BrowserDevToolsDockLayout): number {
  return layout.side === 'bottom' ? layout.bottomFraction : layout.rightFraction
}

// The divider's own drag limits (TabGroupSplitNodeTree's ResizeHandle); this guards saved values.
const MIN_FRACTION = 0.15
const MAX_FRACTION = 0.85

function clampFraction(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(MAX_FRACTION, Math.max(MIN_FRACTION, value))
    : fallback
}

export function normalizeBrowserDevToolsDockLayout(value: unknown): BrowserDevToolsDockLayout {
  const defaults = DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT
  if (typeof value !== 'object' || value === null) {
    return defaults
  }
  return {
    side: 'side' in value && value.side === 'right' ? 'right' : 'bottom',
    bottomFraction: clampFraction(
      'bottomFraction' in value ? value.bottomFraction : undefined,
      defaults.bottomFraction
    ),
    rightFraction: clampFraction(
      'rightFraction' in value ? value.rightFraction : undefined,
      defaults.rightFraction
    )
  }
}

// Overdeck (PAN-6049): the dock layout is one global UI preference in localStorage (D-14).
export const BROWSER_DEVTOOLS_DOCK_STORAGE_KEY = 'overdeck.browser.devtoolsDock'

// Overdeck (PAN-6049): the stored layout, normalized; the default when absent or unreadable.
export function readDevToolsDockLayout(): BrowserDevToolsDockLayout {
  try {
    const stored = window.localStorage.getItem(BROWSER_DEVTOOLS_DOCK_STORAGE_KEY)
    return normalizeBrowserDevToolsDockLayout(stored === null ? null : JSON.parse(stored))
  } catch {
    return DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT
  }
}

// Overdeck (PAN-6049): stores the layout, normalized; a throwing localStorage keeps it in memory only.
export function writeDevToolsDockLayout(layout: BrowserDevToolsDockLayout): BrowserDevToolsDockLayout {
  const normalized = normalizeBrowserDevToolsDockLayout(layout)
  try {
    window.localStorage.setItem(BROWSER_DEVTOOLS_DOCK_STORAGE_KEY, JSON.stringify(normalized))
  } catch {
    // Storage is full or blocked; the layout still applies for this session.
  }
  return normalized
}
