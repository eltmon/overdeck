/**
 * Who controls the tab, in the browser pane (PAN-6038, FR-4, FR-5, FR-11; SPEC `pane.page`
 * bottom strip and `pane.agent-control`). The bottom strip names the controller from this
 * viewer's side, offers Take control or Release control, and shows the stream's measured
 * latency. While an agent controls the tab, a blue strip above the stream names it and says the
 * person's input is paused; Take control hands the tab back (D-6, D-7). Colors per SPEC "Color
 * rules": agent presence is `--info` blue; "You have control" is neutral.
 */
import { browserStreamControlLabel, type BrowserStreamControl } from '../../../../lib/browserStream'
import styles from './BrowserPane.module.css'

export interface BrowserControlStripProps {
  readonly control: BrowserStreamControl | null
  /** The last `stats` latency, or null before the first measurement. */
  readonly latencyMs: number | null
  readonly onTake: () => void
  readonly onRelease: () => void
}

/** The blue strip shown above the stream while an agent controls the tab. */
export function BrowserAgentStrip({ control, onTake }: Pick<BrowserControlStripProps, 'control' | 'onTake'>) {
  if (control?.controller !== 'agent') return null
  const label = control.agent?.label ?? 'An agent'
  return (
    <div className={styles.agentStrip} role="status">
      <span>
        Work agent {label} is using this tab. Your clicks and keys are paused.
      </span>
      {control.canOperate ? (
        <button type="button" className={styles.textButton} onClick={onTake}>
          Take control
        </button>
      ) : null}
    </div>
  )
}

export function BrowserControlStrip({ control, latencyMs, onTake, onRelease }: BrowserControlStripProps) {
  const yours = control?.controller === 'you'
  return (
    <div className={styles.controlStrip}>
      <span role="status" className={styles.controlLabel}>
        {browserStreamControlLabel(control)}
      </span>
      {control?.canOperate ? (
        <button type="button" className={styles.textButton} onClick={yours ? onRelease : onTake}>
          {yours ? 'Release control' : 'Take control'}
        </button>
      ) : null}
      <span className={styles.headSpacer} />
      {latencyMs !== null ? <span className={styles.latency}>Streamed · {latencyMs} ms</span> : null}
    </div>
  )
}
