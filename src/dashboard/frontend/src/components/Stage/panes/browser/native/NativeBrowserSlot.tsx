/**
 * PAN-6050 WI-9 (P14): what the browser pane shows for a native tab in the desktop app: an
 * empty, measured slot. The webview host layer draws the tab's guest over it (nativeSlotStore).
 * The slot is measured every frame while mounted, since a pane can move without resizing.
 */
import { useLayoutEffect, useRef } from 'react'

import styles from './NativeBrowserSlot.module.css'
import { useNativeSlotStore } from './nativeSlotStore'

export function NativeBrowserSlot({ tabId }: { readonly tabId: string }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const setSlot = useNativeSlotStore((state) => state.setSlot)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    let frame = 0
    const measure = () => {
      const box = element.getBoundingClientRect()
      setSlot(tabId, { left: box.left, top: box.top, width: box.width, height: box.height })
      frame = requestAnimationFrame(measure)
    }
    measure()
    return () => {
      cancelAnimationFrame(frame)
      setSlot(tabId, null)
    }
  }, [tabId, setSlot])
  return <div ref={ref} className={styles.slot} data-native-slot={tabId} />
}
