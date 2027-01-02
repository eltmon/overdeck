/**
 * Diff panel — full diff viewer with turn navigation, unified/split views.
 * Adapted from T3Code's DiffPanel.tsx for Overdeck's routing and state.
 */

import { useQuery } from '@tanstack/react-query'
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  ExternalLink,
  GitCompare,
  Rows3,
  Space,
  WrapText,
  X,
} from 'lucide-react'
import {
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { cn } from '../lib/utils'
import { isNativeShell } from '../lib/nativeShell'
import { useTheme } from '../hooks/useTheme'
import { useDiffPreferences } from '../hooks/useDiffPreferences'
import { buildDiffFetchUrl, parseDiffRouteSearch, type DiffCompareMode } from '../lib/diffRouteSearch'
import type { TurnDiffFileChange, TurnDiffSummary } from './chat/chat-types'
import { DiffPanelLoadingState, DiffPanelShell, type DiffPanelMode } from './DiffPanelShell'
import { DiffCompareBar } from './DiffCompareBar'
import { PatchFiles, getRenderablePatch, resolveFileDiffPath } from './diff/PatchFiles'
import { DiffFileBar, type DiffFileView } from './diff/DiffFileBar'
import { DiffMarkdownPreview } from './diff/DiffMarkdownPreview'
import {
  diffPathToRootPath,
  isDeletedDiffFile,
  markdownPreviewSource,
  type PreviewScope,
} from './diff/markdownPreviewSource'
import { isMarkdownPath } from './explorer/code/CodePaneHeader'
import { useExplorerStore } from './explorer/explorerStore'
import { useStageDeck } from './Stage/StageDeckContext'

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatShortTimestamp(iso: string): string {
  try {
    const date = new Date(iso)
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

// ─── URL helpers (Overdeck uses window.history directly) ────────────────────

type DiffUrlParams = {
  diff?: string
  diffTurnId?: string
  diffFilePath?: string
  diffBase?: string
  diffHead?: string
  diffMode?: DiffCompareMode
}

const DIFF_URL_KEYS = ['diff', 'diffTurnId', 'diffFilePath', 'diffBase', 'diffHead', 'diffMode'] as const

/** With `compareOnly` the URL carries only the compare keys (PAN-6703 D2); read it as a compare selection. */
function readDiffParamsFromUrl(compareOnly = false): DiffUrlParams {
  const search = Object.fromEntries(new URLSearchParams(window.location.search))
  return parseDiffRouteSearch(compareOnly ? { ...search, diff: '1', diffTurnId: 'compare' } : search)
}

function writeDiffParamsToUrl(params: DiffUrlParams) {
  const searchParams = new URLSearchParams(window.location.search)
  // Replace every diff param with the new selection
  for (const key of DIFF_URL_KEYS) {
    searchParams.delete(key)
    const value = params[key]
    if (value) searchParams.set(key, value)
  }

  const query = searchParams.toString()
  const url = query
    ? `${window.location.pathname}?${query}`
    : window.location.pathname
  window.history.pushState({}, '', url)
}

function clearDiffParamsFromUrl() {
  writeDiffParamsToUrl({})
}

// ─── Simple toggle button ─────────────────────────────────────────────────────

function ToggleButton(props: {
  pressed: boolean
  onPressedChange: (pressed: boolean) => void
  ariaLabel: string
  title?: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      role="button"
      aria-label={props.ariaLabel}
      title={props.title}
      aria-pressed={props.pressed}
      className={cn(
        'inline-flex size-7 items-center justify-center rounded-md border text-muted-foreground transition-colors',
        props.pressed
          ? 'border-border bg-accent text-accent-foreground'
          : 'border-border/70 bg-background/70 hover:border-border hover:text-foreground/80',
      )}
      onClick={() => props.onPressedChange(!props.pressed)}
    >
      {props.children}
    </button>
  )
}

// ─── File picker (shown when no file is selected) ───────────────────────────

function DiffFilePickerList({ files, onSelectFile, isLoading }: {
  files: TurnDiffFileChange[]
  onSelectFile: (path: string) => void
  isLoading: boolean
}) {
  if (isLoading) return <DiffPanelLoadingState label="Loading file list..." />
  if (files.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
        No changed files in this selection.
      </div>
    )
  }
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }))
  return (
    <div className="flex-1 overflow-auto px-2 py-2">
      <p className="mb-2 px-1 text-[11px] text-muted-foreground/70">
        {files.length} changed file{files.length !== 1 ? 's' : ''} — select a file to view its diff
      </p>
      <div className="space-y-px">
        {sorted.map((file) => {
          const parts = file.path.split('/')
          const fileName = parts.pop() ?? file.path
          const dirPath = parts.join('/')
          return (
            <button
              key={file.path}
              type="button"
              className="group flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] transition-colors hover:bg-accent"
              onClick={() => onSelectFile(file.path)}
            >
              <span className="min-w-0 flex-1 truncate">
                {dirPath && <span className="text-muted-foreground/60">{dirPath}/</span>}
                <span className="text-foreground/90">{fileName}</span>
              </span>
              <span className="shrink-0 tabular-nums">
                {file.additions != null && file.additions > 0 && (
                  <span className="text-success">+{file.additions}</span>
                )}
                {file.deletions != null && file.deletions > 0 && (
                  <span className="ml-1 text-destructive">-{file.deletions}</span>
                )}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

// ─── DiffPanel ────────────────────────────────────────────────────────────────

interface DiffPanelProps {
  mode?: DiffPanelMode
  agentId: string
  turnDiffSummaries: TurnDiffSummary[]
  onClose?: () => void
  diffUrlPrefix?: string
  /** Initial selection for an `isolateSelection` embed: `'full'` (default) =
   *  the all-turns checkpoint thread; `'vs-main'` = current workspace branch vs
   *  main. The drawer Files tab uses `'vs-main'`. Ignored when selection is
   *  URL-driven (the default). */
  defaultView?: 'full' | 'vs-main'
  /** Drive turn/file selection from component-local state instead of the global
   *  `?diff` URL params. Embedded surfaces (the drawer Files tab) opt in so they
   *  neither inherit stale `?diff=1&diffTurnId=…` state left by other surfaces
   *  (e.g. the conversation side panel) nor write back to the shared URL. The
   *  local selection is initialized from `defaultView`. */
  isolateSelection?: boolean
  /** Absolute repo path for the Compare view; the chip is hidden without it. */
  repoPath?: string
  /** Explorer root of the conversation (PAN-5338): enables Open file and Preview reads. */
  explorerRootId?: string | null
  /** Pin the panel to the Compare view: hides the conversation turn strip and the pop-out button (PAN-6703). */
  compareOnly?: boolean
  /** Called with the applied selection after the compare bar applies new refs (PAN-6703). */
  onCompareChange?: (next: { base?: string; head?: string; mode?: DiffCompareMode }) => void
}

export function DiffPanel({
  mode = 'inline',
  agentId,
  turnDiffSummaries,
  onClose,
  diffUrlPrefix,
  defaultView = 'full',
  isolateSelection = false,
  repoPath,
  explorerRootId,
  compareOnly = false,
  onCompareChange,
}: DiffPanelProps) {
  const { resolvedTheme } = useTheme()
  const { prefs: diffPrefs, update: updateDiffPrefs } = useDiffPreferences()
  const diffRenderMode = diffPrefs.diffRenderMode
  const diffWordWrap = diffPrefs.diffWordWrap
  const ignoreWhitespace = diffPrefs.ignoreWhitespace
  const patchViewportRef = useRef<HTMLDivElement>(null)
  const turnStripRef = useRef<HTMLDivElement>(null)
  const [canScrollTurnStripLeft, setCanScrollTurnStripLeft] = useState(false)
  const [canScrollTurnStripRight, setCanScrollTurnStripRight] = useState(false)
  const [urlParams, setUrlParams] = useState(() => readDiffParamsFromUrl(compareOnly))

  // Listen for URL changes (popstate) — only when selection is URL-driven.
  // `isolateSelection` embeds keep their selection in component-local state and
  // ignore the global URL entirely.
  useEffect(() => {
    if (isolateSelection) return
    const onPopState = () => setUrlParams(readDiffParamsFromUrl(compareOnly))
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [isolateSelection, compareOnly])

  // Component-local selection for embedded surfaces (drawer Files tab). Kept
  // separate from the global `?diff` URL so the embed neither inherits stale
  // `?diff` params from other surfaces nor writes back to the shared URL.
  // Initialized from `defaultView` so the Files tab opens on branch-vs-main.
  const [isolatedParams, setIsolatedParams] = useState<DiffUrlParams>(() =>
    defaultView === 'vs-main' ? { diff: '1', diffTurnId: 'vs-main' } : { diff: '1' },
  )

  const effectiveParams = isolateSelection ? isolatedParams : urlParams

  const writeParams = (params: DiffUrlParams) => {
    if (isolateSelection) {
      setIsolatedParams(params)
    } else {
      writeDiffParamsToUrl(params)
      setUrlParams(readDiffParamsFromUrl(compareOnly))
    }
  }
  const clearParams = () => {
    if (isolateSelection) {
      setIsolatedParams({})
    } else {
      clearDiffParamsFromUrl()
      setUrlParams(readDiffParamsFromUrl(compareOnly))
    }
  }

  // Inline embedding (drawer Files tab, conversation side panel) is always
  // rendered — the parent already decided to show it by mounting it. The
  // ?diff=1 param still gates the popout/sheet (sheet-mode) toggle path.
  const diffOpen = mode === 'inline' || effectiveParams.diff === '1'
  const selectedTurnId = effectiveParams.diffTurnId ?? null
  const selectedFilePath = effectiveParams.diffFilePath ?? null

  // The Diff/Preview choice belongs to the file (PAN-5338 D-4): it resets
  // when the selected file changes and survives a scope change for the
  // same file.
  const [fileView, setFileView] = useState<{ path: string; view: DiffFileView } | null>(null)
  const view: DiffFileView = fileView && fileView.path === selectedFilePath ? fileView.view : 'diff'

  // Sort summaries by turn count (newest first)
  const orderedTurnDiffSummaries = useMemo(
    () =>
      [...turnDiffSummaries].sort((left, right) => {
        const leftCount = left.checkpointTurnCount ?? 0
        const rightCount = right.checkpointTurnCount ?? 0
        if (leftCount !== rightCount) return rightCount - leftCount
        return right.completedAt.localeCompare(left.completedAt)
      }),
    [turnDiffSummaries],
  )

  const isVsMain = selectedTurnId === 'vs-main'
  const isCompare = selectedTurnId === 'compare'
  const { diffBase, diffHead, diffMode } = effectiveParams
  // The branch review page defaults to the PR-shaped three-dot diff (PAN-6703 D7).
  const compareMode: DiffCompareMode = diffMode ?? (compareOnly ? 'three-dot' : 'two-dot')
  const compareReady = isCompare && !!repoPath && !!diffBase && !!diffHead
  const selectedTurn =
    selectedTurnId === null || isVsMain || isCompare
      ? undefined
      : (orderedTurnDiffSummaries.find((s) => s.turnId === selectedTurnId) ??
        orderedTurnDiffSummaries[0])

  // Fetch the diff for the selected turn, vs-main, or full conversation
  // When no file is selected, skip the expensive full-diff fetch for turn diffs
  // (the file list is already in the summary). For vs-main/full, fetch file list only.
  // A summary whose file list was capped at 50 (PAN-6483) fetches the turn's full
  // file list instead, with ?filesOnly=1 (no patch is computed).
  const baseUrl = diffUrlPrefix ?? `/api/agents/${encodeURIComponent(agentId)}/diffs`
  const needsFilePicker = !selectedFilePath
  const truncatedTurn = !!selectedTurn?.filesTruncated
  const skipTurnDiffFetch = needsFilePicker && !!selectedTurn && !truncatedTurn

  const { data: diffResponse, isLoading: isLoadingDiff, error: diffError } = useQuery({
    queryKey: isCompare
      ? ['diff-compare', repoPath, diffBase, diffHead, compareMode, selectedFilePath ?? null, ignoreWhitespace]
      : isVsMain
      ? ['diff-vs-main', agentId, selectedFilePath ?? null, ignoreWhitespace]
      : selectedTurn
        ? ['diff-turn', agentId, selectedTurn.turnId, selectedFilePath ?? null, ignoreWhitespace]
        : ['diff-full', agentId, selectedFilePath ?? null, ignoreWhitespace],
    queryFn: async () => {
      const path = isVsMain
        ? `${baseUrl}/vs-main`
        : selectedTurn
          ? `${baseUrl}/${encodeURIComponent(selectedTurn.turnId)}`
          : `${baseUrl}/full`
      const whitespace = ignoreWhitespace ? '1' : null
      const url = isCompare
        ? buildDiffFetchUrl('/api/diffs/compare', {
            repo: repoPath, base: diffBase, head: diffHead, mode: compareMode,
            file: selectedFilePath, ignoreWhitespace: whitespace,
          })
        : buildDiffFetchUrl(path, {
            file: selectedFilePath,
            ignoreWhitespace: whitespace,
            filesOnly: selectedTurn && needsFilePicker && truncatedTurn ? '1' : null,
          })
      const res = await fetch(url)
      const body = await res.json().catch(() => null) as { diff?: string; files?: TurnDiffFileChange[]; error?: string } | null
      // The compare route explains 400s (unknown ref, disallowed repo) in `error`.
      if (!res.ok) throw new Error(body?.error ?? 'Failed to fetch diff')
      return body ?? {}
    },
    enabled: diffOpen && !skipTurnDiffFetch && (!isCompare || compareReady),
  })
  const compareError = isCompare && diffError instanceof Error ? diffError.message : null

  // For turn diffs without a file selected, use the summary's file list; a
  // truncated summary prefers the fetched full list (PAN-6483).
  const filePickerFiles: TurnDiffFileChange[] | undefined = needsFilePicker
    ? (truncatedTurn ? (diffResponse?.files ?? selectedTurn?.files) : (selectedTurn?.files ?? diffResponse?.files))
    : undefined

  const selectedPatch = diffResponse?.diff
  const hasResolvedPatch = typeof selectedPatch === 'string'
  const hasNoNetChanges = hasResolvedPatch && selectedPatch.trim().length === 0

  // PatchFiles renders a non-empty patch (parsed files, or the raw text with its reason).
  const hasRenderablePatch = hasResolvedPatch && !hasNoNetChanges

  // ─── Markdown preview (PAN-5338) ───────────────────────────────────────────

  const selectedDiffFile = useMemo(() => {
    const renderable = getRenderablePatch(selectedPatch, `diff-panel:${resolvedTheme}`)
    if (renderable?.kind !== 'files') return undefined
    return (
      renderable.files.find((f) => resolveFileDiffPath(f) === selectedFilePath) ??
      (renderable.files.length === 1 ? renderable.files[0] : undefined)
    )
  }, [selectedPatch, selectedFilePath, resolvedTheme])

  const listKind = (truncatedTurn ? (diffResponse?.files ?? selectedTurn?.files) : (selectedTurn?.files ?? diffResponse?.files))
    ?.find((f) => f.path === selectedFilePath)?.kind

  const previewable =
    !!selectedFilePath &&
    isMarkdownPath(selectedFilePath) &&
    hasResolvedPatch &&
    !isDeletedDiffFile(selectedDiffFile, listKind)

  const rootAbs = useExplorerStore((s) =>
    explorerRootId ? (s.roots[explorerRootId]?.dirs['']?.absPath ?? null) : null,
  )
  const repoRoot = isVsMain ? ((diffResponse as { repoRoot?: string | null } | undefined)?.repoRoot ?? null) : null
  const rootPath = selectedFilePath
    ? diffPathToRootPath(selectedFilePath, { repoRoot, rootAbs, cwd: repoPath ?? null })
    : null

  const deck = useStageDeck()
  const onOpenFile =
    deck?.openBeside && explorerRootId && rootPath
      ? () => deck.openBeside!({ rootId: explorerRootId, path: rootPath })
      : undefined

  const previewScope: PreviewScope = isCompare
    ? { kind: 'compare' }
    : isVsMain
      ? { kind: 'vs-main' }
      : selectedTurn
        ? { kind: 'turn', newest: selectedTurn.turnId === orderedTurnDiffSummaries[0]?.turnId }
        : { kind: 'full' }
  const agentRoute = baseUrl.startsWith('/api/agents/')

  // Scroll to selected file
  useEffect(() => {
    if (!selectedFilePath || !patchViewportRef.current) return
    const target = Array.from(
      patchViewportRef.current.querySelectorAll<HTMLElement>('[data-diff-file-path]'),
    ).find((element) => element.dataset.diffFilePath === selectedFilePath)
    target?.scrollIntoView({ block: 'nearest' })
  }, [selectedFilePath, selectedPatch])

  // ─── Turn strip scroll management ─────────────────────────────────────────

  const updateTurnStripScrollState = useCallback(() => {
    const element = turnStripRef.current
    if (!element) {
      setCanScrollTurnStripLeft(false)
      setCanScrollTurnStripRight(false)
      return
    }
    const maxScrollLeft = Math.max(0, element.scrollWidth - element.clientWidth)
    setCanScrollTurnStripLeft(element.scrollLeft > 4)
    setCanScrollTurnStripRight(element.scrollLeft < maxScrollLeft - 4)
  }, [])

  const scrollTurnStripBy = useCallback((offset: number) => {
    const element = turnStripRef.current
    if (!element) return
    element.scrollBy({ left: offset, behavior: 'smooth' })
  }, [])

  const onTurnStripWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    const element = turnStripRef.current
    if (!element) return
    if (element.scrollWidth <= element.clientWidth + 1) return
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
    event.preventDefault()
    element.scrollBy({ left: event.deltaY, behavior: 'auto' })
  }, [])

  useEffect(() => {
    const element = turnStripRef.current
    if (!element) return
    const frameId = window.requestAnimationFrame(() => updateTurnStripScrollState())
    const onScroll = () => updateTurnStripScrollState()
    element.addEventListener('scroll', onScroll, { passive: true })
    const resizeObserver = new ResizeObserver(() => updateTurnStripScrollState())
    resizeObserver.observe(element)
    return () => {
      window.cancelAnimationFrame(frameId)
      element.removeEventListener('scroll', onScroll)
      resizeObserver.disconnect()
    }
  }, [updateTurnStripScrollState])

  useEffect(() => {
    const frameId = window.requestAnimationFrame(() => updateTurnStripScrollState())
    return () => window.cancelAnimationFrame(frameId)
  }, [orderedTurnDiffSummaries, selectedTurnId, updateTurnStripScrollState])

  useEffect(() => {
    const element = turnStripRef.current
    if (!element) return
    const selectedChip = element.querySelector<HTMLElement>("[data-turn-chip-selected='true']")
    selectedChip?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
  }, [selectedTurn?.turnId, selectedTurnId])

  // ─── Navigation ───────────────────────────────────────────────────────────

  const selectTurn = (turnId: string) => {
    writeParams({ diff: '1', diffTurnId: turnId })
  }

  const selectFile = (filePath: string) => {
    const turnId = selectedTurnId ?? undefined
    writeParams({
      diff: '1',
      ...(turnId && { diffTurnId: turnId }),
      diffFilePath: filePath,
      ...(isCompare && { diffBase, diffHead, diffMode }),
    })
  }

  const selectWholeConversation = () => {
    writeParams({ diff: '1' })
  }

  const selectVsMain = () => {
    writeParams({ diff: '1', diffTurnId: 'vs-main' })
  }

  // Opening Compare keeps any previous refs; applying new refs drops diffFilePath.
  const selectCompare = (next: { base?: string; head?: string; mode?: DiffCompareMode } = {
    base: diffBase, head: diffHead, mode: diffMode,
  }) => {
    writeParams({ diff: '1', diffTurnId: 'compare', diffBase: next.base, diffHead: next.head, diffMode: next.mode })
    onCompareChange?.(next)
  }

  const handleClose = () => {
    clearParams()
    onClose?.()
  }

  // ─── Header with turn strip and controls ──────────────────────────────────

  const headerRow = (
    <>
      {compareOnly ? <div className="min-w-0 flex-1" /> : <div className="relative min-w-0 flex-1">
        {canScrollTurnStripLeft && (
          <div className="pointer-events-none absolute inset-y-0 left-8 z-10 w-7 bg-gradient-to-r from-card to-transparent" />
        )}
        {canScrollTurnStripRight && (
          <div className="pointer-events-none absolute inset-y-0 right-8 z-10 w-7 bg-gradient-to-l from-card to-transparent" />
        )}
        <button
          type="button"
          className={cn(
            'absolute left-0 top-1/2 z-20 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md border bg-background/90 text-muted-foreground transition-colors',
            canScrollTurnStripLeft
              ? 'border-border/70 hover:border-border hover:text-foreground'
              : 'cursor-not-allowed border-border/40 text-muted-foreground/40',
          )}
          onClick={() => scrollTurnStripBy(-180)}
          disabled={!canScrollTurnStripLeft}
          aria-label="Scroll turn list left"
        >
          <ChevronLeft className="size-3.5" />
        </button>
        <button
          type="button"
          className={cn(
            'absolute right-0 top-1/2 z-20 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md border bg-background/90 text-muted-foreground transition-colors',
            canScrollTurnStripRight
              ? 'border-border/70 hover:border-border hover:text-foreground'
              : 'cursor-not-allowed border-border/40 text-muted-foreground/40',
          )}
          onClick={() => scrollTurnStripBy(180)}
          disabled={!canScrollTurnStripRight}
          aria-label="Scroll turn list right"
        >
          <ChevronRight className="size-3.5" />
        </button>
        <div
          ref={turnStripRef}
          className="turn-chip-strip flex gap-1 overflow-x-auto px-8 py-0.5"
          onWheel={onTurnStripWheel}
        >
          <button
            type="button"
            className="shrink-0 rounded-md"
            onClick={selectWholeConversation}
            data-turn-chip-selected={selectedTurnId === null}
          >
            <div
              className={cn(
                'rounded-md border px-2 py-1 text-left transition-colors',
                selectedTurnId === null
                  ? 'border-border bg-accent text-accent-foreground'
                  : 'border-border/70 bg-background/70 text-muted-foreground/80 hover:border-border hover:text-foreground/80',
              )}
            >
              <div className="text-[10px] leading-tight font-medium">All turns</div>
            </div>
          </button>
          <button
            type="button"
            className="shrink-0 rounded-md"
            onClick={selectVsMain}
            data-turn-chip-selected={isVsMain}
          >
            <div
              className={cn(
                'rounded-md border px-2 py-1 text-left transition-colors',
                isVsMain
                  ? 'border-border bg-accent text-accent-foreground'
                  : 'border-border/70 bg-background/70 text-muted-foreground/80 hover:border-border hover:text-foreground/80',
              )}
            >
              <div className="text-[10px] leading-tight font-medium">vs main</div>
            </div>
          </button>
          {repoPath && !isNativeShell() && (
            <button
              type="button"
              className="shrink-0 rounded-md"
              onClick={() => selectCompare()}
              data-turn-chip-selected={isCompare}
            >
              <div
                className={cn(
                  'flex items-center gap-1 rounded-md border px-2 py-1 text-left transition-colors',
                  isCompare
                    ? 'border-border bg-accent text-accent-foreground'
                    : 'border-border/70 bg-background/70 text-muted-foreground/80 hover:border-border hover:text-foreground/80',
                )}
              >
                <GitCompare className="size-2.5" />
                <span className="text-[10px] leading-tight font-medium">Compare…</span>
              </div>
            </button>
          )}
          {orderedTurnDiffSummaries.map((summary, index) => (
            <button
              key={summary.turnId}
              type="button"
              className="shrink-0 rounded-md"
              onClick={() => selectTurn(summary.turnId)}
              title={summary.turnId}
              data-turn-chip-selected={summary.turnId === selectedTurn?.turnId}
            >
              <div
                className={cn(
                  'rounded-md border px-2 py-1 text-left transition-colors',
                  summary.turnId === selectedTurn?.turnId
                    ? 'border-border bg-accent text-accent-foreground'
                    : 'border-border/70 bg-background/70 text-muted-foreground/80 hover:border-border hover:text-foreground/80',
                )}
              >
                <div className="flex items-center gap-1">
                  <span className="text-[10px] leading-tight font-medium">
                    Turn {summary.checkpointTurnCount ?? orderedTurnDiffSummaries.length - index}
                  </span>
                  <span className="text-[9px] leading-tight opacity-70">
                    {formatShortTimestamp(summary.completedAt)}
                  </span>
                </div>
              </div>
            </button>
          ))}
        </div>
      </div>}
      <div className="flex shrink-0 items-center gap-1">
        <ToggleButton
          pressed={diffRenderMode === 'stacked'}
          onPressedChange={() => updateDiffPrefs({ diffRenderMode: 'stacked' })}
          ariaLabel="Stacked diff view"
        >
          <Rows3 className="size-3" />
        </ToggleButton>
        <ToggleButton
          pressed={diffRenderMode === 'split'}
          onPressedChange={() => updateDiffPrefs({ diffRenderMode: 'split' })}
          ariaLabel="Split diff view"
        >
          <Columns2 className="size-3" />
        </ToggleButton>
        <ToggleButton
          pressed={diffWordWrap}
          onPressedChange={(v) => updateDiffPrefs({ diffWordWrap: v })}
          ariaLabel={diffWordWrap ? 'Disable diff line wrapping' : 'Enable diff line wrapping'}
          title={diffWordWrap ? 'Disable line wrapping' : 'Enable line wrapping'}
        >
          <WrapText className="size-3" />
        </ToggleButton>
        <ToggleButton
          pressed={ignoreWhitespace}
          onPressedChange={(v) => updateDiffPrefs({ ignoreWhitespace: v })}
          ariaLabel={ignoreWhitespace ? 'Show whitespace changes' : 'Ignore whitespace changes'}
          title={ignoreWhitespace ? 'Show whitespace changes' : 'Ignore whitespace changes'}
        >
          <Space className="size-3" />
        </ToggleButton>
        {mode === 'inline' && !compareOnly && (
          <button
            type="button"
            className="inline-flex size-7 items-center justify-center rounded-md border border-border/70 bg-background/70 text-muted-foreground transition-colors hover:border-border hover:text-foreground/80"
            onClick={() => {
              // Pop out ONLY the diff into a standalone window — not the whole
              // host page. The dedicated /popout/diff route re-renders a bare
              // DiffPanel from these params (prefix = the fetch base, so the
              // popout refetches its own summaries + diffs).
              const params = new URLSearchParams()
              params.set('diff', '1')
              params.set('prefix', baseUrl)
              params.set('agentId', agentId)
              if (repoPath) params.set('repo', repoPath)
              if (selectedTurnId) params.set('diffTurnId', selectedTurnId)
              if (selectedFilePath) params.set('diffFilePath', selectedFilePath)
              if (isCompare && diffBase) params.set('diffBase', diffBase)
              if (isCompare && diffHead) params.set('diffHead', diffHead)
              if (isCompare && diffMode) params.set('diffMode', diffMode)
              if (explorerRootId) params.set('root', explorerRootId)
              window.open(`/popout/diff?${params.toString()}`, '_blank', 'width=1000,height=800')
            }}
            aria-label="Open diff in new window"
            title="Pop out"
          >
            <ExternalLink className="size-3" />
          </button>
        )}
        {onClose && (
          <button
            type="button"
            className="inline-flex size-7 items-center justify-center rounded-md border border-border/70 bg-background/70 text-muted-foreground transition-colors hover:border-border hover:text-foreground/80"
            onClick={handleClose}
            aria-label="Close diff panel"
          >
            <X className="size-3" />
          </button>
        )}
      </div>
    </>
  )

  // ─── Render ───────────────────────────────────────────────────────────────

  if (!diffOpen) return null

  return (
    <DiffPanelShell mode={mode} header={headerRow}>
      {isCompare && repoPath && (
        <DiffCompareBar
          repoPath={repoPath}
          base={diffBase ?? ''}
          head={diffHead ?? ''}
          mode={compareMode}
          error={compareError}
          onApply={selectCompare}
        />
      )}
      {isCompare && (!compareReady || compareError) ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          {!repoPath ? 'Compare needs a repository path.' : compareError ? '' : 'Pick a base and head to compare.'}
        </div>
      ) : needsFilePicker ? (
        <DiffFilePickerList files={filePickerFiles ?? []} onSelectFile={selectFile} isLoading={isLoadingDiff && !filePickerFiles} />
      ) : (
        <>
          <DiffFileBar
            // needsFilePicker is false here, so selectedFilePath is set.
            path={selectedFilePath!}
            previewable={previewable}
            view={view}
            onView={(v) => setFileView({ path: selectedFilePath!, view: v })}
            onOpenFile={onOpenFile}
          />
          <div
            ref={patchViewportRef}
            className="diff-panel-viewport min-h-0 min-w-0 flex-1 overflow-hidden"
          >
            {previewable && view === 'preview' ? (
              <DiffMarkdownPreview
                source={markdownPreviewSource({
                  file: selectedDiffFile,
                  scope: previewScope,
                  agentRoute,
                  rootId: explorerRootId ?? null,
                  rootPath,
                })}
              />
            ) : !hasRenderablePatch ? (
              isLoadingDiff ? (
                <DiffPanelLoadingState label="Loading checkpoint diff..." />
              ) : (
                <div className="flex h-full items-center justify-center px-3 py-2 text-xs text-muted-foreground/70">
                  <p>
                    {hasNoNetChanges
                      ? 'No net changes in this selection.'
                      : 'No patch available for this selection.'}
                  </p>
                </div>
              )
            ) : (
              <PatchFiles patch={selectedPatch} cacheScope={`diff-panel:${resolvedTheme}`} />
            )}
          </div>
        </>
      )}
    </DiffPanelShell>
  )
}
