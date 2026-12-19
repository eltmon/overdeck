/**
 * The dashboard codebase timelapse (PAN-6669): a project's or a workspace's
 * history played by the `@overdeck/timelapse` player, colored by extension,
 * agent, model, harness or issue, with the merged-PR rail, the daily spend
 * strip and click-through into the file explorer, the issue view and the
 * conversation or agent session behind a commit.
 *
 * - The player is themed from the dashboard tokens (timelapseTheme.ts) and
 *   remounts when the theme changes, keeping its time and color-by key.
 * - A workspace timelapse opens at its fork point ("Left main") and plays.
 * - The mounted player stays while a later fetch answers 202; it remounts
 *   only for ready data with another head sha.
 * - A workspace timelapse is live (useTimelapseLive.ts): new commits append
 *   to the player, and a remount at the same head re-applies them.
 */
import { mount, type Attributes, type TimelapseController, type TrackPoint } from '@overdeck/timelapse'
import { useEffect, useRef, useState } from 'react'

import { timelapseTheme } from './timelapseTheme'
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
}

export const COLOR_BY_OPTIONS = [
  { key: 'extension', label: 'Extension' },
  { key: 'agent', label: 'Agent' },
  { key: 'model', label: 'Model' },
  { key: 'harness', label: 'Harness' },
  { key: 'issue', label: 'Issue' },
] as const

type ColorByKey = (typeof COLOR_BY_OPTIONS)[number]['key']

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

interface MountedPlayer {
  controller: TimelapseController
  headSha: string
  themeVersion: number
}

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

export function TimelapseView({ target, actions }: TimelapseViewProps) {
  const query = useTimelapseData(target)
  const result = query.data
  const ready = result?.state === 'ready' ? result : null
  const hostRef = useRef<HTMLDivElement>(null)
  const playerRef = useRef<MountedPlayer | null>(null)
  const actionsRef = useRef(actions)
  const colorByRef = useRef<ColorByKey>('extension')
  const [colorBy, setColorBy] = useState<ColorByKey>('extension')
  const [themeVersion, setThemeVersion] = useState(0)
  const [selection, setSelection] = useState<Selection | null>(null)
  /** Live commits applied to the player since its data was fetched. */
  const liveAppendsRef = useRef<LiveAppend[]>([])

  const live = useTimelapseLive({
    target,
    headSha: ready?.headSha ?? null,
    getController: () => playerRef.current?.controller ?? null,
    remember: (append) => liveAppendsRef.current.push(append),
  })

  useEffect(() => {
    actionsRef.current = actions
  })

  // Follow Broadsheet/Ledger and light/dark switches without a reload.
  useEffect(() => {
    const observer = new MutationObserver(() => setThemeVersion((v) => v + 1))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const host = hostRef.current
    if (!ready || !host) return
    const previous = playerRef.current
    if (previous && previous.headSha === ready.headSha && previous.themeVersion === themeVersion) return

    const sameHead = previous?.headSha === ready.headSha
    const resume = previous && sameHead ? previous.controller.getStats() : null
    previous?.controller.destroy()
    playerRef.current = null

    const theme = timelapseTheme()
    host.dataset.themeBackground = theme.background ?? ''
    const attributes = attributesOf(ready.data)
    const controller = mount(host, ready.data as Parameters<typeof mount>[1], {
      theme,
      autoplay: false,
      wheelZoom: 'modifier',
      colorBy: colorByRef.current,
      onSelectFile(path, info) {
        const sha = info.lastCommit ?? null
        setSelection({ path, sha, values: sha ? (attributes[sha] ?? {}) : {} })
        actionsRef.current.revealFile(path)
      },
      onTrackClick(point: TrackPoint) {
        if (point.href?.startsWith('/issues/')) {
          actionsRef.current.openIssue(decodeURIComponent(point.href.slice('/issues/'.length)))
        } else {
          controller.seek(point.t)
        }
      },
    })
    playerRef.current = { controller, headSha: ready.headSha, themeVersion }
    if (sameHead) {
      for (const append of liveAppendsRef.current) controller.appendEvents(append.events, append.attributes)
    } else {
      liveAppendsRef.current = []
    }

    if (resume) {
      controller.seek(resume.t)
      if (resume.playing) controller.play()
    } else if (ready.forkT !== null) {
      controller.seek(ready.forkT)
      controller.play()
    } else {
      controller.play()
    }
  }, [ready, themeVersion])

  useEffect(
    () => () => {
      playerRef.current?.controller.destroy()
      playerRef.current = null
    },
    [],
  )

  const status = statusText(result, query.isError)
  const blocked = result !== undefined && result.state !== 'ready' && result.state !== 'building'

  const chooseColorBy = (key: ColorByKey) => {
    colorByRef.current = key
    setColorBy(key)
    playerRef.current?.controller.setColorBy(key)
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
        {ready ? (
          <a className={styles.button} href={timelapseExportUrl(target)} download>
            Export HTML
          </a>
        ) : (
          <button type="button" className={styles.button} disabled>
            Export HTML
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
      <div ref={hostRef} className={blocked ? styles.hostHidden : styles.host} data-testid="timelapse-host" />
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
    </div>
  )
}
