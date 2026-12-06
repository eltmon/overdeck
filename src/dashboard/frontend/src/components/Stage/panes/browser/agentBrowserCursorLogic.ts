// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/components/preview/agentBrowserCursorLogic.ts @ 3001ddd865
//
// PAN-6042 (browser epic PAN-6035, pillar P6, T3-35): how visible the agent cursor is. Overdeck
// adds `cursorController`, which reads the stream's `control` output.
import type { BrowserStreamControl } from '../../../../lib/browserStream'

export type BrowserController = 'human' | 'agent' | 'none'

/** How long the cursor stays fully opaque after each move or click. */
export const CURSOR_ACTIVE_MS = 700

export function agentBrowserCursorOpacity(active: boolean, controller: BrowserController): number {
  if (active) return 1
  return controller === 'human' ? 0.18 : 0.35
}

/** Who controls the tab, as the cursor sees it: a person (any viewer), the agent, or nobody. */
export function cursorController(control: BrowserStreamControl | null): BrowserController {
  if (!control) return 'none'
  if (control.controller === 'you' || control.controller === 'another-viewer') return 'human'
  return control.controller === 'agent' ? 'agent' : 'none'
}
