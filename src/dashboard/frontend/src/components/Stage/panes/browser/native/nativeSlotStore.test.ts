import { beforeEach, describe, expect, it } from 'vitest'

import { useNativeSlotStore } from './nativeSlotStore'

// PAN-6050 WI-9: the slot each pane registers for its native tab.

beforeEach(() => {
  useNativeSlotStore.setState({ slots: {} })
})

describe('nativeSlotStore', () => {
  it('records, moves and removes a slot', () => {
    const { setSlot } = useNativeSlotStore.getState()
    setSlot('tab-1', { left: 0, top: 0, width: 10, height: 10 })
    setSlot('tab-1', { left: 5, top: 0, width: 10, height: 10 })
    expect(useNativeSlotStore.getState().slots['tab-1']).toEqual({ left: 5, top: 0, width: 10, height: 10 })
    setSlot('tab-1', null)
    expect(useNativeSlotStore.getState().slots).toEqual({})
  })

  it('keeps the same state for an unchanged rect, so measuring every frame re-renders nothing', () => {
    const { setSlot } = useNativeSlotStore.getState()
    setSlot('tab-1', { left: 1, top: 2, width: 3, height: 4 })
    const before = useNativeSlotStore.getState().slots
    setSlot('tab-1', { left: 1, top: 2, width: 3, height: 4 })
    setSlot('tab-2', null)
    expect(useNativeSlotStore.getState().slots).toBe(before)
  })
})

describe('letterboxRect (PAN-6050 WI-12)', () => {
  it('fills the box under Fill and centres a fixed size in it, cut to the box', async () => {
    const { letterboxRect } = await import('./NativeBrowserSlot')
    const box = { left: 100, top: 50, width: 800, height: 600 }
    expect(letterboxRect(box, null)).toEqual(box)
    expect(letterboxRect(box, { width: 390, height: 844 })).toEqual({ left: 305, top: 50, width: 390, height: 600 })
  })
})
