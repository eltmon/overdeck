/**
 * The drop overlay (PAN-6039 WI-31, FR-17): while files are dragged over the stream it says what
 * a drop does — "Drop to give these files to the page", or "Take control to drop files" for a
 * viewer that does not control the tab — and it shows why a drop failed.
 */
import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserDropOverlay.module.css'
import { TAKE_CONTROL_TO_DROP, useBrowserDropStore } from './useBrowserDrop'

export function BrowserDropOverlay() {
  const { paneId, canOperate } = useBrowserChromeContext()
  const state = useBrowserDropStore((store) => store.byPane[paneId])
  return (
    <>
      {state?.over ? (
        <div className={styles.overlay} role="status">
          <span className={styles.message}>{canOperate ? 'Drop to give these files to the page' : TAKE_CONTROL_TO_DROP}</span>
        </div>
      ) : null}
      {state?.notice ? (
        <div className={styles.notice} role="alert">
          {state.notice}
        </div>
      ) : null}
    </>
  )
}
