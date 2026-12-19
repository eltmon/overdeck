/**
 * The dashboard codebase timelapse (PAN-6669): a project's or a workspace's
 * history played by the `@overdeck/timelapse` player, colored by extension,
 * agent, model, harness or issue, with the merged-PR rail, the daily spend
 * strip and click-through into the file explorer, the issue view and the
 * conversation or agent session behind a commit.
 *
 * - The player (TimelapsePlayer.tsx, PAN-6708) is themed from the dashboard
 *   tokens and remounts when the theme changes, keeping its time and color-by key.
 * - A workspace timelapse opens at its fork point ("Left main") and plays.
 * - The mounted player stays while a later fetch answers 202; it remounts
 *   only for ready data with another head sha.
 * - A workspace timelapse is live (useTimelapseLive.ts): new commits append
 *   to the player, and a remount at the same head re-applies them.
 * - Export (PAN-6708) offers the HTML page and a Video clip (ClipExportDialog);
 *   Share opens the Shared Sessions dialog for this timelapse. Neither shows
 *   for a target that is missing or not a git repository (Share) or not ready
 *   (Export).
 */
import { timelapseTargetId } from '@overdeck/contracts'
import type { Attributes, TimelapseController, TrackPoint } from '@overdeck/timelapse'
import { Users } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { openShareDialog } from '../chat/sharing/ShareDialog'

import { MenuItemButton, MenuOverlay, MenuSurface } from '../shared/ContextMenu'
import { ClipExportDialog, type ClipExportDeps } from './ClipExportDialog'
import { COLOR_BY_OPTIONS, type ColorByKey } from './colorByOptions'
import { pickClipMimeType, type ClipRecording } from './clipRecorder'
import { TimelapsePlayer } from './TimelapsePlayer'
import { useTimelapseLive, type LiveAppend } from './useTimelapseLive'
import { timelapseExportUrl, useTimelapseData, type TimelapseFetchResult, type TimelapseTarget } from './useTimelapseData'
import styles from './timelapse.module.css'

export interface TimelapseActions {
  revealFile(path: string): void
  openFile(path: string): void
  openIssue(issueId: string): void
  openConversation(name: string): void
  openAgentSession(sessionId: string, issueId: string, agentId: string): void
}

export interface TimelapseViewProps {
  target: TimelapseTarget
  actions: TimelapseActions
  /** The pane label; it names exported clips. */
  label?: string
  /** Test seam for the clip dialog (PAN-6708). */
  clipDeps?: Partial<ClipExportDeps>
}

const PHASE_TEXT = {
  git: 'reading history',
  attribution: 'attributing commits',
  spend: 'adding spend',
  assemble: 'assembling',
} as const

const NOT_FOUND_TEXT: Record<string, string> = {
  'unknown-project': 'This project is not registered.',
  'unknown-workspace': 'This workspace no longer exists.',
  'workspace-path-missing': "This workspace's folder is not on this machine.",
}

const NO_ISSUE = 'No issue'

interface Selection {
  path: string
  sha: string | null
  values: Record<string, string>
}

type ReadyResult = Extract<TimelapseFetchResult, { state: 'ready' }>

function statusText(result: TimelapseFetchResult | undefined, isError: boolean): string | null {
  if (isError) return 'Timelapse could not be loaded.'
  if (!result) return 'Loading timelapse…'
  switch (result.state) {
    case 'ready':
      return null
    case 'building':
      return `Building timelapse: ${PHASE_TEXT[result.phase] ?? 'working'}…`
    case 'not-git':
      return 'Timelapse needs a git repository.'
    case 'not-found':
      return NOT_FOUND_TEXT[result.error] ?? 'Timelapse target not found.'
    case 'failed':
      return `Timelapse failed: ${result.error}`
  }
}

function attributesOf(data: unknown): Attributes {
  const attributes = (data as { attributes?: unknown } | null)?.attributes
  return attributes && typeof attributes === 'object' ? (attributes as Attributes) : {}
}

export function TimelapseView({ target, actions, label, clipDeps }: TimelapseViewProps) {
  const query = useTimelapseData(target)
  const result = query.data
  const ready = result?.state === 'ready' ? result : null
  // The mounted player stays while a later fetch answers 202; it remounts only for ready data with another head sha.
  const [shown, setShown] = useState<ReadyResult | null>(ready)
  if (ready && ready.headSha !== shown?.headSha) setShown(ready)
  const controllerRef = useRef<TimelapseController | null>(null)
  const [controller, setController] = useState<TimelapseController | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const exportButtonRef = useRef<HTMLButtonElement>(null)
  const [clipFromT, setClipFromT] = useState<number | null>(null)
  /** The open clip recording (PAN-6708 D8): holds theme remounts and is cancelled before the player goes away. */
  const [recording, setRecording] = useState<ClipRecording | null>(null)
  const recordingRef = useRef<ClipRecording | null>(null)
  const [colorBy, setColorBy] = useState<ColorByKey>('extension')
  const [selection, setSelection] = useState<Selection | null>(null)
  /** Live commits applied to the player since its data was fetched, and the head they apply to. */
  const liveAppendsRef = useRef<LiveAppend[]>([])
  const liveHeadRef = useRef<string | null>(null)

  const live = useTimelapseLive({
    target,
    headSha: ready?.headSha ?? null,
    getController: () => controllerRef.current,
    remember: (append) => liveAppendsRef.current.push(append),
  })

  const onController = (controller: TimelapseController | null) => {
    if (!controller) {
      // The player is going away (new data, a theme switch or an unmount): cancel a recording, and close the
      // clip dialog so it reopens with the next player's history bounds. A recording holds theme remounts.
      recordingRef.current?.cancel()
      setClipFromT(null)
    }
    controllerRef.current = controller
    setController(controller)
    if (!controller || !shown) return
    // A remount at the same head (theme switch) re-applies the live commits; a new head starts over.
    if (liveHeadRef.current === shown.headSha) {
      for (const append of liveAppendsRef.current) controller.appendEvents(append.events, append.attributes)
    } else {
      liveAppendsRef.current = []
      liveHeadRef.current = shown.headSha
    }
  }

  const attributes = attributesOf(shown?.data)
  const clipMimeType = pickClipMimeType()

  useEffect(() => {
    recordingRef.current = recording
  }, [recording])

  const openClipDialog = () => {
    setExportOpen(false)
    const current = controllerRef.current
    if (!current) return
    setClipFromT(shown?.forkT ?? current.getPlayback().startT)
  }

  const status = statusText(result, query.isError)
  const blocked = result !== undefined && result.state !== 'ready' && result.state !== 'building'

  const chooseColorBy = (key: ColorByKey) => {
    setColorBy(key)
  }

  const issue = selection?.values.issue && selection.values.issue !== NO_ISSUE ? selection.values.issue : null
  const agent = selection?.values.agent ?? null
  const conversation = selection?.values.conversation ?? null
  const sessionId = selection?.values.sessionId ?? null

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <span className={styles.title}>Timelapse</span>
        <label className={styles.field}>
          <span>Color by</span>
          <select
            aria-label="Color by"
            value={colorBy}
            onChange={(event) => chooseColorBy(event.target.value as ColorByKey)}
          >
            {COLOR_BY_OPTIONS.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <span className="relative inline-flex">
          <button
            ref={exportButtonRef}
            type="button"
            className={styles.button}
            aria-haspopup="menu"
            aria-expanded={exportOpen}
            disabled={!ready}
            onClick={() => setExportOpen((open) => !open)}
          >
            Export
          </button>
          {exportOpen && ready && (
            <>
              <MenuOverlay onClick={() => setExportOpen(false)} />
              <MenuSurface
                aria-label="Export timelapse"
                onClose={() => setExportOpen(false)}
                returnFocusRef={exportButtonRef}
                className="absolute left-0 top-full z-[1000] mt-1 min-w-[180px]"
              >
                <a
                  role="menuitem"
                  className="relative flex w-full cursor-pointer select-none items-center gap-2 rounded px-3 py-1.5 text-left text-xs text-foreground no-underline outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground"
                  href={timelapseExportUrl(target)}
                  download
                  onClick={() => setExportOpen(false)}
                >
                  HTML page
                </a>
                <MenuItemButton
                  disabled={clipMimeType === null || controller === null}
                  title={clipMimeType === null ? 'This browser cannot record video' : undefined}
                  onClick={openClipDialog}
                >
                  Video clip…
                </MenuItemButton>
              </MenuSurface>
            </>
          )}
        </span>
        {result?.state !== 'not-found' && result?.state !== 'not-git' && (
          <button
            type="button"
            className={styles.button}
            onClick={() => openShareDialog({ kind: 'timelapse', targetId: timelapseTargetId(target), title: label ?? 'Timelapse' })}
          >
            <Users size={12} aria-hidden="true" />
            Share
          </button>
        )}
        {live && <span className={styles.status}>Live</span>}
        {status && <span className={styles.status}>{status}</span>}
        {(result?.state === 'failed' || query.isError) && (
          <button type="button" className={styles.button} onClick={() => void query.refetch()}>
            Retry
          </button>
        )}
      </div>
      {shown ? (
        <TimelapsePlayer
          className={blocked ? styles.hostHidden : styles.host}
          data={shown.data}
          forkT={shown.forkT}
          colorBy={colorBy}
          holdRemount={recording !== null}
          onController={onController}
          onSelectFile={(path, info) => {
            const sha = info.lastCommit ?? null
            setSelection({ path, sha, values: sha ? (attributes[sha] ?? {}) : {} })
            actions.revealFile(path)
          }}
          onTrackClick={(point: TrackPoint) => {
            if (point.href?.startsWith('/issues/')) {
              actions.openIssue(decodeURIComponent(point.href.slice('/issues/'.length)))
            } else {
              controllerRef.current?.seek(point.t)
            }
          }}
        />
      ) : (
        <div className={blocked ? styles.hostHidden : styles.host} data-testid="timelapse-host" />
      )}
      {selection && (
        <div className={styles.detail} data-testid="timelapse-detail">
          <span className={styles.path} title={selection.path}>
            {selection.path}
          </span>
          {selection.sha && <code className={styles.sha}>{selection.sha.slice(0, 8)}</code>}
          {issue && (
            <button type="button" className={styles.link} onClick={() => actions.openIssue(issue)}>
              Open issue {issue}
            </button>
          )}
          {agent && conversation && (
            <button type="button" className={styles.link} onClick={() => actions.openConversation(conversation)}>
              Open conversation {conversation}
            </button>
          )}
          {agent && !conversation && sessionId && (
            <button type="button" className={styles.link} onClick={() => actions.openAgentSession(sessionId, issue ?? '', agent)}>
              Open session of {agent}
            </button>
          )}
          {agent && !conversation && !sessionId && <span className={styles.meta}>{agent}</span>}
          {selection.values.model && <span className={styles.meta}>{selection.values.model}</span>}
          {selection.values.harness && <span className={styles.meta}>{selection.values.harness}</span>}
          <button type="button" className={styles.link} onClick={() => actions.openFile(selection.path)}>
            Open file
          </button>
          <button type="button" className={styles.link} aria-label="Close commit details" onClick={() => setSelection(null)}>
            Close
          </button>
        </div>
      )}
      {clipFromT !== null && controller && (
        <ClipExportDialog
          controller={controller}
          label={label ?? 'Timelapse'}
          defaultFromT={clipFromT}
          onRecording={setRecording}
          onClose={() => {
            setClipFromT(null)
            // The menu item that opened the dialog is gone, so focus returns to Export.
            exportButtonRef.current?.focus()
          }}
          deps={clipDeps}
        />
      )}
    </div>
  )
}
