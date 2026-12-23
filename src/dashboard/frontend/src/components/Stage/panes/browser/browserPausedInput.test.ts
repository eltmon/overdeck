import { describe, expect, it } from 'vitest'

import type { BrowserStreamControl } from '../../../../lib/browserStream'
import { pausedInputAnchor, pausedInputOf, PINNED_STAGE_HEIGHT_PX } from './browserPausedInput'

const control = (over: Partial<BrowserStreamControl>): BrowserStreamControl => ({
  type: 'control',
  canOperate: true,
  controller: 'unclaimed',
  agent: null,
  generation: 1,
  dialog: null,
  ...over,
})

describe('pausedInputOf', () => {
  it('gives each control state its own reason, message and action', () => {
    expect(pausedInputOf(null)).toEqual({
      reason: 'connecting',
      message: "Still connecting to this tab. Clicks and keys don't reach the page yet.",
      canTake: false,
    })
    expect(pausedInputOf(control({ controller: 'you' }))).toBeNull()
    expect(pausedInputOf(control({ controller: 'unclaimed' }))).toEqual({
      reason: 'unclaimed',
      message: "Nobody has control of this tab, so clicks and keys don't reach the page.",
      canTake: true,
    })
    expect(pausedInputOf(control({ controller: 'another-viewer' }))).toEqual({
      reason: 'another-viewer',
      message: 'Another viewer has control, so your clicks and keys are paused.',
      canTake: true,
    })
    expect(pausedInputOf(control({ controller: 'agent', agent: { id: 'agent-1', label: 'PAN-1 · work' } }))).toEqual({
      reason: 'agent',
      message: 'PAN-1 · work is using this tab, so your clicks and keys are paused. Taking control pauses the agent.',
      canTake: true,
    })
    expect(pausedInputOf(control({ controller: 'agent', agent: null }))).toEqual({
      reason: 'agent',
      message: 'An agent is using this tab, so your clicks and keys are paused. Taking control pauses the agent.',
      canTake: true,
    })
    // read-only wins over the controller.
    expect(pausedInputOf(control({ controller: 'agent', canOperate: false }))).toEqual({
      reason: 'read-only',
      message: "This session can only watch. Clicks and keys don't reach the page.",
      canTake: false,
    })
  })
})

describe('pausedInputAnchor', () => {
  const stage = { left: 10, top: 20, width: 500, height: 600 }

  it('places the card beside the click', () => {
    const below = pausedInputAnchor({ x: 10 + 100, y: 20 + 50 }, stage)
    expect(below.placement).toBe('below')
    expect(below.xPercent).toBeCloseTo((100 / 500) * 100)
    expect(below.yPercent).toBeCloseTo((50 / 600) * 100)

    const above = pausedInputAnchor({ x: 10 + 100, y: 20 + 500 }, stage)
    expect(above.placement).toBe('above')
    expect(above.xPercent).toBeCloseTo((100 / 500) * 100)
    expect(above.yPercent).toBeCloseTo((500 / 600) * 100)
  })

  it('pins the card away from the click in a short stage, and to the bottom without a point', () => {
    const shortStage = { left: 0, top: 0, width: 240, height: PINNED_STAGE_HEIGHT_PX - 1 }
    expect(pausedInputAnchor({ x: 10, y: 10 }, shortStage).placement).toBe('pinned-bottom')
    expect(pausedInputAnchor({ x: 10, y: shortStage.height - 10 }, shortStage).placement).toBe('pinned-top')
    expect(pausedInputAnchor(null, stage)).toEqual({ placement: 'pinned-bottom', xPercent: 0, yPercent: 100 })
  })
})
