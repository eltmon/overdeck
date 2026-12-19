/**
 * What a viewer of a Shared Sessions timelapse share sees (PAN-6708 WI-17, FR-16).
 *
 * The host sends the timelapse over the share's `timelapse` channel (`useSharedJoin` keeps it in
 * `timelapse`). Before it arrives the screen says the host is connecting or building; when the host
 * cannot send it, the screen says why. A ready timelapse plays read-only in `TimelapsePlayer` with
 * a local **Color by** choice; a click on a track point seeks there. There is no export, no share
 * and no file action, and click-through links never arrive (the host strips them, as the HTML
 * export does).
 *
 * The player is loaded lazily, so the shared route does not pull it into the main bundle. Data the
 * player rejects (for example a newer packed format from a newer host) shows a notice here instead of
 * taking down the page.
 */
import type { TimelapseController } from '@overdeck/timelapse'
import { Component, lazy, Suspense, useRef, useState, type ReactNode } from 'react'

import { COLOR_BY_OPTIONS, type ColorByKey } from '../../timelapse/colorByOptions'
import styles from '../../timelapse/timelapse.module.css'
import type { SharedTimelapseState } from './useSharedJoin'

const TimelapsePlayer = lazy(() => import('../../timelapse/TimelapsePlayer'))

const UNAVAILABLE_TEXT = {
  target_not_found: 'This timelapse is no longer available on the host.',
  not_a_git_repo: "The host's timelapse needs a git repository.",
  build_failed: 'The host could not build this timelapse.',
  too_large: 'This timelapse is too large to share.',
} as const

const NOTE = 'px-4 py-6 text-sm text-muted-foreground'

/** Contains a player mount error (invalid data) to this view. Keyed by head sha, so new data retries. */
class PlayerBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  override render(): ReactNode {
    if (this.state.failed) return <p className={NOTE}>This timelapse could not be shown.</p>
    return this.props.children
  }
}

export function SharedTimelapseView({ timelapse }: { timelapse: SharedTimelapseState }) {
  const [colorBy, setColorBy] = useState<ColorByKey>('extension')
  const controllerRef = useRef<TimelapseController | null>(null)

  if (timelapse.status === 'waiting') return <p className={NOTE}>Connecting to the host…</p>
  if (timelapse.status === 'building') {
    return (
      <p className={NOTE}>
        The host is building the timelapse… <span className="text-xs">{timelapse.phase}</span>
      </p>
    )
  }
  if (timelapse.status === 'unavailable') return <p className={NOTE}>{UNAVAILABLE_TEXT[timelapse.reason]}</p>

  return (
    <div data-testid="shared-timelapse" className="flex min-h-0 flex-1 flex-col">
      <div className={styles.toolbar}>
        <span className={styles.title}>{timelapse.title}</span>
        <label className={styles.field}>
          <span>Color by</span>
          <select aria-label="Color by" value={colorBy} onChange={(event) => setColorBy(event.target.value as ColorByKey)}>
            {COLOR_BY_OPTIONS.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <PlayerBoundary key={timelapse.headSha}>
        <Suspense fallback={<p className={NOTE}>Loading the player…</p>}>
          <TimelapsePlayer
            className={styles.host}
            data={timelapse.data}
            forkT={timelapse.forkT}
            colorBy={colorBy}
            onController={(controller) => {
              controllerRef.current = controller
            }}
            onTrackClick={(point) => controllerRef.current?.seek(point.t)}
          />
        </Suspense>
      </PlayerBoundary>
    </div>
  )
}
