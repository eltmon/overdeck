/**
 * Why input to a watched browser page is paused, and where the card that says so goes (PAN-6952).
 * Pure: BrowserStreamView decides when to show the card, BrowserPausedPrompt draws it.
 */
import type { BrowserStreamControl } from '../../../../lib/browserStream'

export type PausedInputReason = 'connecting' | 'read-only' | 'agent' | 'another-viewer' | 'unclaimed'

export interface PausedInput {
  readonly reason: PausedInputReason
  readonly message: string
  /** The viewer may take control from here. */
  readonly canTake: boolean
}

/** Null when this viewer controls the tab, so nothing is paused. */
export function pausedInputOf(control: BrowserStreamControl | null): PausedInput | null {
  if (!control) {
    return { reason: 'connecting', message: "Still connecting to this tab. Clicks and keys don't reach the page yet.", canTake: false }
  }
  if (control.controller === 'you') return null
  if (!control.canOperate) {
    return { reason: 'read-only', message: "This session can only watch. Clicks and keys don't reach the page.", canTake: false }
  }
  if (control.controller === 'agent') {
    const label = control.agent?.label ?? 'An agent'
    return {
      reason: 'agent',
      message: `${label} is using this tab, so your clicks and keys are paused. Taking control pauses the agent.`,
      canTake: true,
    }
  }
  if (control.controller === 'another-viewer') {
    return { reason: 'another-viewer', message: 'Another viewer has control, so your clicks and keys are paused.', canTake: true }
  }
  return { reason: 'unclaimed', message: "Nobody has control of this tab, so clicks and keys don't reach the page.", canTake: true }
}

/** Under this stage height half the stage cannot hold the card, so it goes to the edge away from the click. */
export const PINNED_STAGE_HEIGHT_PX = 280

export interface PausedInputAnchor {
  readonly placement: 'below' | 'above' | 'pinned-top' | 'pinned-bottom'
  /** The click, in % of the stage. */
  readonly xPercent: number
  readonly yPercent: number
}

/** `point` is in client px; null for a key or a paste, which has no place on the page. */
export function pausedInputAnchor(
  point: { readonly x: number; readonly y: number } | null,
  stage: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
): PausedInputAnchor {
  if (!point || stage.width < 1 || stage.height < 1) return { placement: 'pinned-bottom', xPercent: 0, yPercent: 100 }
  const xPercent = ((point.x - stage.left) / stage.width) * 100
  const yPercent = ((point.y - stage.top) / stage.height) * 100
  const topHalf = yPercent < 50
  if (stage.height < PINNED_STAGE_HEIGHT_PX) return { placement: topHalf ? 'pinned-bottom' : 'pinned-top', xPercent, yPercent }
  return { placement: topHalf ? 'below' : 'above', xPercent, yPercent }
}
