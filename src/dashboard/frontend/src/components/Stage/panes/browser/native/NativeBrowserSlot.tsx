/**
 * PAN-6050 WI-9 (P14): what the browser pane shows for a native tab in the desktop app: an
 * empty, measured slot. The webview host layer draws the tab's guest over it (nativeSlotStore).
 * The slot is measured every frame while mounted, since a pane can move without resizing.
 * WI-12 (D-12): with a fixed viewport (a Preset or Freeform) the guest gets that CSS size,
 * centred in the slot and cut to it (letterboxed); under Fill it fills the slot.
 */
import { useLayoutEffect, useRef } from 'react'

import styles from './NativeBrowserSlot.module.css'
import { useNativeSlotStore, type NativeSlotRect } from './nativeSlotStore'

/** The guest's rect in a measured box: the box itself, or a fixed size centred in it. */
export function letterboxRect(box: NativeSlotRect, size: { readonly width: number; readonly height: number } | null): NativeSlotRect {
  if (size === null) return box
  const width = Math.min(size.width, box.width)
  const height = Math.min(size.height, box.height)
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height }
}

export function NativeBrowserSlot({
  tabId,
  fixedSize = null,
}: {
  readonly tabId: string
  /** The tab's Preset or Freeform size in CSS px; null under Fill. */
  readonly fixedSize?: { readonly width: number; readonly height: number } | null
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const setSlot = useNativeSlotStore((state) => state.setSlot)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    let frame = 0
    const measure = () => {
      const box = element.getBoundingClientRect()
      setSlot(tabId, letterboxRect({ left: box.left, top: box.top, width: box.width, height: box.height }, fixedSize))
      frame = requestAnimationFrame(measure)
    }
    measure()
    return () => {
      cancelAnimationFrame(frame)
      setSlot(tabId, null)
    }
  }, [tabId, setSlot, fixedSize?.width, fixedSize?.height])
  return <div ref={ref} className={styles.slot} data-native-slot={tabId} />
}
