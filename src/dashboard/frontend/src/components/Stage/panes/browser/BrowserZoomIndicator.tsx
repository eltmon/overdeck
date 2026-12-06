/**
 * The zoom indicator (PAN-6039 WI-24, FR-7): "<percent>%" in the middle of the page for 1.5 s
 * after the zoom changes, and a small "<percent>%" chip in the stream's top-right corner while
 * the site is not at 100 %. Pressing the chip resets the zoom.
 */
import { useEffect, useState } from 'react'

import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserZoomIndicator.module.css'

export const ZOOM_FLASH_MS = 1_500

export function BrowserZoomIndicator() {
  const { snapshot, canOperate, actions } = useBrowserChromeContext()
  const percent = snapshot?.zoomPercent ?? 100
  const tabId = snapshot?.tabId ?? null
  // The zoom the indicator last saw for this tab; a change flashes it.
  const [seen, setSeen] = useState({ tabId, percent })
  const [flash, setFlash] = useState(false)
  if (seen.tabId !== tabId || seen.percent !== percent) {
    setSeen({ tabId, percent })
    setFlash(seen.tabId === tabId)
  }
  useEffect(() => {
    if (!flash) return
    const timer = setTimeout(() => setFlash(false), ZOOM_FLASH_MS)
    return () => clearTimeout(timer)
  }, [flash, percent])

  return (
    <>
      {flash ? (
        <div className={styles.flash} role="status" aria-label="Zoom">
          {percent}%
        </div>
      ) : null}
      {percent !== 100 ? (
        <button
          type="button"
          className={styles.chip}
          title="Zoom; press to reset"
          aria-label={`Zoom ${percent}%, reset`}
          disabled={!canOperate}
          onClick={() => actions.zoom('reset')}
        >
          {percent}%
        </button>
      ) : null}
    </>
  )
}
