/**
 * The card a watcher sees after clicking, tapping or typing on a page they do not control
 * (PAN-6952): why input is paused and, when they may, Take control. BrowserStreamView shows it and
 * closes it once the server confirms control; the ignored input is never sent. Neutral colors: the
 * agent's blue stays on BrowserAgentStrip.
 */
import type { CSSProperties, Ref } from 'react'

import type { BrowserStreamControl } from '../../../../lib/browserStream'
import { pausedInputOf, type PausedInputAnchor } from './browserPausedInput'
import paneStyles from './BrowserPane.module.css'
import styles from './BrowserPausedPrompt.module.css'

export interface BrowserPausedPromptProps {
  readonly ref?: Ref<HTMLDivElement>
  readonly control: BrowserStreamControl | null
  readonly anchor: PausedInputAnchor
  /** `byKeyboard`: the button was pressed with a key, so focus may go back to the page. */
  readonly onTake: (byKeyboard: boolean) => void
  readonly onDismiss: (byKeyboard: boolean) => void
}

export function BrowserPausedPrompt({ ref, control, anchor, onTake, onDismiss }: BrowserPausedPromptProps) {
  const paused = pausedInputOf(control)
  if (!paused) return null
  return (
    <div
      ref={ref}
      role="group"
      aria-label="Page input is paused"
      className={styles.card}
      data-browser-paused={paused.reason}
      data-placement={anchor.placement}
      style={{ '--paused-x': `${anchor.xPercent}%`, '--paused-y': `${anchor.yPercent}%` } as CSSProperties}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        onDismiss(true)
      }}
    >
      <p role="alert" className={styles.message}>
        {paused.message}
      </p>
      <div className={styles.actions}>
        {paused.canTake ? (
          <button type="button" className={paneStyles.primaryButton} onClick={(event) => onTake(event.detail === 0)}>
            Take control
          </button>
        ) : null}
        <button type="button" className={paneStyles.textButton} onClick={(event) => onDismiss(event.detail === 0)}>
          Dismiss
        </button>
      </div>
    </div>
  )
}
