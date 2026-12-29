/**
 * Code pane (PAN-5187, FR-7, FR-19): one file of an explorer root in Monaco.
 *
 * CodePaneSlot mounts it with `key = rootId + path`, so a preview pane that is
 * retargeted to another file unmounts this component and mounts a fresh one:
 * the read, the draft binding and every per-file subscription follow the
 * new path without per-path effect bookkeeping.
 *
 * The text lives in the drafts store (code-drafts.ts), not in component
 * state, so unsaved edits survive the pane unmounting.
 */
import { parseOutsideRootId, type ExplorerReadFileResult } from '@overdeck/contracts'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { usePanesStore } from '../../../lib/panesStore'
import { MarkdownTab } from '../../CommandDeck/ZoneCOverviewTabs/MarkdownTab'
import { pickViewer } from '../viewers/viewer-router'
import styles from '../../Stage/stage.module.css'
import type { PaneWrapperProps } from '../../Stage/types'
import { EditorBar } from '../edit/EditorBar'
import { popoutDeckKey } from '../../Stage/paneWindows/messages'
import { openPaneWindow } from '../../Stage/paneWindows/openPaneWindow'
import { useStageDeck } from '../../Stage/StageDeckContext'
import { useWorkDockStore } from '../../dock/workDockStore'
import { useRootLabel } from '../rootForConversation'
import { explorerErrorCode, explorerErrorMessage, parseRootId, readFile } from '../explorer-rpc'
import { openCodePane } from '../openCodePane'
import { draftKey, isDraftDirty, useCodeDrafts } from './code-drafts'
import { MonacoCodeEditor, type CodeEditorInstance, type CodePosition } from './MonacoCodeEditor'
import { ChangesView } from './ChangesView'
import { CodePaneHeader, isMarkdownPath, type CodePaneView } from './CodePaneHeader'
import { copyCodeLink } from './copyCodeLink'
import { ExternalChangeBanner } from './ExternalChangeBanner'
import { useCodePaneSave } from './useCodePaneSave'
import { ChangedLineMarks } from './useChangedLineMarks'
import { adoptedStashId, ADOPTED_STASH_MAX_AGE_MS, registerCodeEditor, takeStashedViewState, takeViewState } from './view-state-registry'
import { isRootNotFound, StaleCodeTab } from './StaleCodeTab'
import { readDisk, useExternalChange } from './useExternalChange'
import { findHeadingBySlug } from '../../../lib/remarkHeadingSlugs'
import { DocLinkNavigatorProvider, type DocLinkNavigator } from '../../chat/docLinkNavigation'
import { selectCanStep, useDocHistoryStore } from '../../../lib/docHistory'
import { navigatePreviewInPlace, stepPreviewHistory } from './preview-navigation'
import { applyPreviewScrollRatio, takePendingPreviewScroll } from './preview-scroll'
import { CodeAtRefPane } from './CodeAtRefPane'
import { OutsideFileNotice } from '../outside/OutsideFileNotice'
import { OutsideFileView } from '../outside/OutsideFileView'
import { usePlanVerdict } from '../../xbrief/usePlanVerdict'
import { usePlanDrafts } from '../../xbrief/planDrafts'

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string; missing?: boolean }
  /** PAN-7858: the path is a link that leads out of its root. */
  | { status: 'outside' }
  | { status: 'stale' }
  | { status: 'ready'; result: ExplorerReadFileResult }

// PAN-5188's viewer host: images, PDFs, audio, fonts, tables, archives and
// large text. Its viewers lazy-load in turn (PAN-5188 D-1, the §6.7 seam).
const FileViewer = lazy(() => import('../viewers/FileViewer'))
// PAN-7058: an xBRIEF plan opens in the plan viewer; its JSON is the other view.
const PlanPane = lazy(() => import('../../xbrief/PlanPane'))
const PLAN_VIEW_LABELS = { edit: 'JSON', preview: 'Plan' }

function Placeholder({ title, hint, testId }: { title: string; hint?: string; testId: string }) {
  return (
    <div className={styles.placeholder} data-testid={testId}>
      <div className={styles.placeholderTitle}>{title}</div>
      {hint ? <div className={styles.placeholderHint}>{hint}</div> : null}
    </div>
  )
}

export function CodePane({ pane, ctx }: PaneWrapperProps) {
  const rootId = pane.explorerRootId
  const path = pane.explorerPath
  if (!rootId || !path) return <Placeholder title="No file" hint="This code tab has no file path." testId="code-pane-no-file" />
  if (parseOutsideRootId(rootId) !== null) {
    return <OutsideFileView rootId={rootId} path={path} line={pane.explorerRevealLine} revealNonce={pane.explorerRevealNonce} />
  }
  if (pane.explorerRef) return <CodeAtRefPane rootId={rootId} path={path} commit={pane.explorerRef} pane={pane} workspaceId={ctx.workspaceId} />
  return <CodePaneForFile rootId={rootId} path={path} pane={pane} workspaceId={ctx.workspaceId} />
}

function CodePaneForFile({
  rootId,
  path,
  pane,
  workspaceId,
}: {
  rootId: string
  path: string
  pane: PaneWrapperProps['pane']
  workspaceId: string
}) {
  const key = draftKey(rootId, path)
  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [reload, setReload] = useState(0)
  const [wordWrap, setWordWrap] = useState<'on' | 'off'>('on')
  // The pane spec holds the view (PAN-6389 D1); local state covers a pane that is not in the store.
  const [localView, setLocalView] = useState<CodePaneView | null>(null)
  const chosenView = pane.explorerView ?? localView
  const setView = (next: CodePaneView) => {
    setLocalView(next)
    usePanesStore.getState().updatePane(workspaceId, pane.paneId, { explorerView: next })
  }
  // The diff in the body: the Changes view (HEAD) or the banner's Compare (disk).
  const [diff, setDiff] = useState<'head' | 'disk' | null>(null)
  // The cursor carried between the plain editor and the diff's modified side.
  const diffEditor = useRef<CodeEditorInstance | null>(null)
  const carriedPosition = useRef<CodePosition | null>(null)
  const [editor, setEditor] = useState<CodeEditorInstance | null>(null)
  // The editor bar found the edit workspace gone (C-D13b). A retarget remounts the pane, so it resets.
  const [statusStale, setStatusStale] = useState(false)
  const markStale = useCallback(() => setStatusStale(true), [])
  const text = useCodeDrafts((s) => s.drafts[key]?.text)
  const external = useExternalChange(rootId, path)
  const { setState: setExternal } = external
  const rootLabel = useRootLabel(rootId) ?? rootId
  const deck = useStageDeck()
  // PAN-5290 FR-6: mark the lines the conversation beside this pane changed (plain editor only).
  const conversation = deck?.conversationBeside?.(pane.paneId) ?? null
  const dirty = useCodeDrafts((s) => isDraftDirty(s.drafts[key]))

  useEffect(() => {
    let cancelled = false
    readFile(rootId, path)
      .then((result) => {
        if (cancelled) return
        if (result.kind === 'text') {
          const diskText = result.text ?? ''
          // An unsaved draft from an earlier visit that disk no longer matches.
          if (!useCodeDrafts.getState().loaded(key, diskText, result.signature)) {
            setExternal({ kind: 'changed', diskText, diskSignature: result.signature })
          }
        }
        setLoad({ status: 'ready', result })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        // PAN-5290 FR-13: the root is gone (a merged or discarded edit workspace).
        if (isRootNotFound(error)) {
          setLoad({ status: 'stale' })
          return
        }
        if (explorerErrorCode(error) === 'PATH_OUTSIDE_ROOT') {
          setLoad({ status: 'outside' })
          return
        }
        const missing = explorerErrorCode(error) === 'NOT_FOUND'
        setLoad({ status: 'error', message: missing ? 'This file no longer exists.' : explorerErrorMessage(error), missing })
      })
    return () => {
      cancelled = true
    }
  }, [rootId, path, key, setExternal, reload])

  // Reveal the line content search asked for (D-C23): once on mount and once
  // per new nonce, not again when the editor remounts after the diff closes.
  const revealLine = pane.explorerRevealLine
  const revealColumn = pane.explorerRevealColumn
  const revealNonce = pane.explorerRevealNonce
  const revealedNonce = useRef<number | undefined | null>(null)
  useEffect(() => {
    if (!editor || revealLine === undefined || revealedNonce.current === revealNonce) return
    revealedNonce.current = revealNonce
    editor.setPosition({ lineNumber: revealLine, column: revealColumn ?? 1 })
    editor.revealLineInCenter(revealLine)
    editor.focus()
  }, [editor, revealLine, revealColumn, revealNonce])

  // PAN-6389 D8: scroll the Preview to the heading a link named, once per nonce.
  const previewRef = useRef<HTMLDivElement | null>(null)
  const revealSlug = pane.explorerRevealSlug
  const scrolledNonce = useRef<number | undefined | null>(null)
  const loadStatus = load.status
  useEffect(() => {
    const container = previewRef.current
    if (!container || revealSlug === undefined || scrolledNonce.current === revealNonce) return
    scrolledNonce.current = revealNonce
    findHeadingBySlug(container, revealSlug)?.scrollIntoView({ block: 'start' })
  }, [revealSlug, revealNonce, loadStatus, chosenView])

  // PAN-6387 D10: restore the Preview scroll a pane window handed over, once.
  useEffect(() => {
    const container = previewRef.current
    if (!container) return
    const ratio = takePendingPreviewScroll(pane.paneId)
    if (ratio !== undefined) applyPreviewScrollRatio(container, ratio)
  }, [pane.paneId, loadStatus, chosenView])

  // PAN-5290 C-D12: a root switch carried this file's cursor, scroll and focus
  // from the pane that showed it on the old root; restore them once, then
  // register the editor so the next switch can carry them on.
  useEffect(() => {
    if (!editor) return
    // PAN-6404 D11: a tab that just moved windows brings its view state through storage.
    const carried =
      takeViewState(key) ??
      takeStashedViewState(pane.paneId) ??
      takeStashedViewState(adoptedStashId(key), ADOPTED_STASH_MAX_AGE_MS)
    if (carried) {
      editor.restoreViewState(carried.viewState as Parameters<CodeEditorInstance['restoreViewState']>[0])
      if (carried.focused) editor.focus()
    }
    return registerCodeEditor(key, editor)
  }, [editor, key, pane.paneId])
  // While the diff is open its modified side is the live editor.
  const diffRegistration = useRef<(() => void) | null>(null)
  useEffect(() => () => diffRegistration.current?.(), [])

  // Back from the diff: put the cursor where it was on the modified side.
  useEffect(() => {
    const position = carriedPosition.current
    if (!editor || diff || !position) return
    carriedPosition.current = null
    editor.setPosition(position)
    editor.revealPositionInCenter(position)
    editor.focus()
  }, [editor, diff])

  const planDraft = usePlanDrafts((s) => s.drafts[key])
  const verdict = usePlanVerdict(path, load.status === 'ready' && load.result.kind === 'text' ? (text ?? load.result.text) : undefined)

  const rootRef = parseRootId(rootId)
  const isProjectRoot = rootRef?.kind === 'project'
  // PAN-5191: a project root is editable; the first save moves the edit to an edit workspace.
  const writable = load.status === 'ready' && load.result.kind === 'text' && (load.result.writable || isProjectRoot)
  const preview = pane.explorerPreview === true
  const save = useCodePaneSave({ rootId, path, workspaceId, paneId: pane.paneId, writable, preview })
  const toggleWrap = useCallback(() => setWordWrap((w) => (w === 'on' ? 'off' : 'on')), [])
  const switchDiff = useCallback(
    (next: 'head' | 'disk' | null) => {
      carriedPosition.current = (diff ? diffEditor.current : editor)?.getPosition() ?? null
      if (diff) {
        diffEditor.current = null
        diffRegistration.current?.()
        diffRegistration.current = null
      }
      if (!diff && next) setEditor(null)
      setLocalView('edit')
      usePanesStore.getState().updatePane(workspaceId, pane.paneId, { explorerView: 'edit' })
      setDiff(next)
    },
    [diff, editor, workspaceId, pane.paneId],
  )
  const toggleChanges = useCallback(() => switchDiff(diff === 'head' ? null : 'head'), [diff, switchDiff])
  const onDiffMount = useCallback(
    (instance: CodeEditorInstance) => {
      diffEditor.current = instance
      diffRegistration.current?.()
      diffRegistration.current = registerCodeEditor(key, instance)
    },
    [key],
  )
  const keepOpen = useCallback(
    () => usePanesStore.getState().updatePane(workspaceId, pane.paneId, { explorerPreview: false }),
    [workspaceId, pane.paneId],
  )
  // Ctrl/Cmd+S while focus is anywhere in this pane, e.g. its header (D-C17).
  // The editor's own action handles it while the editor has focus.
  const { saveNow, conflict, clearConflict, overwrite } = save

  // A save refused with DISK_CONFLICT: show what disk holds now.
  useEffect(() => {
    if (!conflict) return
    let cancelled = false
    readDisk(rootId, path)
      .then((read) => {
        // Reload from disk may have cleaned the draft while this read ran; a
        // refused save of edits that no longer exist needs no banner.
        if (cancelled || !isDraftDirty(useCodeDrafts.getState().drafts[key])) return
        setExternal(read.missing ? { kind: 'deleted' } : { kind: 'changed', diskText: read.text, diskSignature: read.signature })
      })
      .catch((error: unknown) => {
        console.warn('[explorer-code] re-read after a refused save failed', error)
      })
      .finally(() => {
        if (!cancelled) clearConflict()
      })
    return () => {
      cancelled = true
    }
  }, [conflict, rootId, path, key, setExternal, clearConflict])

  const externalState = external.state
  const resolveChange = useCallback(
    (apply: (diskText: string, diskSignature: string) => void) => {
      if (externalState.kind !== 'changed') return
      apply(externalState.diskText, externalState.diskSignature)
      if (diff === 'disk') switchDiff(null)
      setExternal({ kind: 'clean' })
    },
    [externalState, diff, switchDiff, setExternal],
  )
  const onReload = useCallback(
    () => resolveChange((diskText, signature) => useCodeDrafts.getState().reset(key, diskText, signature)),
    [resolveChange, key],
  )
  const onKeepMine = useCallback(
    () => resolveChange((diskText, signature) => useCodeDrafts.getState().keepMine(key, diskText, signature)),
    [resolveChange, key],
  )
  const onOverwrite = useCallback(() => resolveChange(() => overwrite()), [resolveChange, overwrite])
  // Compare closes when the banner clears by itself (e.g. disk went back to the base).
  useEffect(() => {
    if (diff === 'disk' && externalState.kind !== 'changed') switchDiff(null)
  }, [diff, externalState.kind, switchDiff])
  const onCompare = useCallback(() => switchDiff(diff === 'disk' ? null : 'disk'), [diff, switchDiff])
  // PAN-5290 FR-4: inside a Stage the renamed file opens beside the chat like every other open.
  const onOpenRenamed = useCallback(
    (newPath: string) => {
      if (deck?.openBeside) deck.openBeside({ rootId, path: newPath })
      else openCodePane(workspaceId, { rootId, path: newPath })
    },
    [deck, workspaceId, rootId],
  )
  // PAN-5290 FR-3: make this pane active and show its file in the dock's Files tab.
  const onReveal = useMemo(() => {
    const openDock = deck?.openDock
    if (!openDock) return undefined
    return () => {
      usePanesStore.getState().setActivePane(workspaceId, pane.paneId)
      // The Files tab ignores a reveal on another root: a dock pinned elsewhere follows this file first.
      const override = useWorkDockStore.getState().byDeck[workspaceId]?.rootOverride
      if (override !== undefined && override !== rootId) useWorkDockStore.getState().setRootOverride(workspaceId, rootId, pane.paneId)
      openDock({ tab: 'files', reveal: { rootId, path } })
    }
  }, [deck, workspaceId, pane.paneId, rootId, path])
  const onPaneKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        saveNow()
      }
    },
    [saveNow],
  )

  // PAN-5337: the Preview tab's document-relative links resolve against this.
  const docLocation = useMemo(() => ({ rootId, path }), [rootId, path])

  // PAN-6389 D4: Markdown links in this pane's Preview navigate the tab in place.
  const selfRef = { deckKey: workspaceId, paneId: pane.paneId, rootId, path }
  const linkNavigator: DocLinkNavigator = { openFile: (target) => navigatePreviewInPlace(selfRef, target) }
  const canBack = useDocHistoryStore(selectCanStep(pane.paneId, 'back'))
  const canForward = useDocHistoryStore(selectCanStep(pane.paneId, 'forward'))
  const history = {
    canBack,
    canForward,
    onBack: () => stepPreviewHistory(selfRef, 'back'),
    onForward: () => stepPreviewHistory(selfRef, 'forward'),
  }

  // PAN-7058: a tab can hold plan edits for a file its root does not have, or for a root that is gone. Keep them in view.
  const stale = load.status === 'stale' || statusStale
  const missing = load.status === 'error' && load.missing === true
  if (planDraft && (stale || missing)) {
    const where = stale ? 'This file’s workspace no longer exists.' : `${rootLabel} doesn’t have this file.`
    const what = planDraft.copy
      ? `Your edits to the copy ${planDraft.copy.name} are here. Export them to keep them.`
      : stale
        ? 'Your unsaved plan edits are here. Export a copy to keep them.'
        : 'Your unsaved plan edits are here, and Save to file creates it.'
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-col overflow-clip" data-testid="code-pane-plan-missing">
        <p role="status" className="border-b border-border px-3 py-1.5 text-xs text-warning-foreground">
          {where} {what}
        </p>
        <div className="min-h-0 flex-1">
          <Suspense fallback={<Placeholder title="Loading…" testId="code-pane-loading" />}>
            <PlanPane
              rootId={rootId}
              path={path}
              plan={planDraft.base}
              text={planDraft.text}
              writable
              exportOnly={stale}
              onCreated={stale ? undefined : () => setReload((n) => n + 1)}
            />
          </Suspense>
        </div>
      </div>
    )
  }
  if (stale) {
    return <StaleCodeTab rootId={rootId} path={path} deckKey={workspaceId} paneId={pane.paneId} />
  }
  if (load.status === 'loading' || verdict === 'checking') return <Placeholder title="Loading…" testId="code-pane-loading" />
  if (load.status === 'outside') {
    return (
      <OutsideFileNotice
        rootId={rootId}
        path={path}
        onAllowed={(target) =>
          usePanesStore.getState().updatePane(workspaceId, pane.paneId, { explorerRootId: target.rootId, explorerPath: target.name })
        }
      />
    )
  }
  if (load.status === 'error') return <Placeholder title="Couldn’t open file" hint={load.message} testId="code-pane-error" />
  const { result } = load
  const viewer = pickViewer(path, result)
  // A viewer-only file (binary, large text, or a text read such as an ASCII
  // PDF that only a viewer can show) never opens in Monaco.
  if (result.kind !== 'text' || (viewer.kind !== 'text' && !viewer.textEditable)) {
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="code-pane-viewer">
        <Suspense fallback={<Placeholder title="Loading…" testId="code-pane-loading" />}>
          <FileViewer rootId={rootId} path={path} read={result} wordWrap={wordWrap === 'on'} />
        </Suspense>
      </div>
    )
  }
  const viewerPreview = viewer.kind !== 'text' && viewer.textEditable
  // Unsaved plan edits stay reachable when the file on disk stops being a valid plan.
  const plan = verdict?.plan !== undefined ? verdict : planDraft ? { plan: planDraft.base, text: planDraft.text } : null
  const isPlan = plan !== null
  const previewable = viewerPreview || isPlan || isMarkdownPath(path)
  const view = chosenView ?? (viewerPreview || isPlan ? 'preview' : 'edit')
  const showPreview = previewable && view === 'preview'
  // Compare shows the disk text only while the banner reports it.
  const diskDiff = diff === 'disk' && externalState.kind === 'changed' ? externalState.diskText : undefined

  // PAN-6718: the deck pane (.pane) is overflow:auto. Monaco's automaticLayout leaves its DOM at the
  // last measured pixel size for a frame, and the editor bar rewraps when a scrollbar takes width, so
  // any overflow here toggles the deck pane's scrollbars forever. Clip at the root, never at the
  // Monaco wrapper: Monaco hovers on line 1 paint above the wrapper, over the editor bar.
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-clip" data-testid="code-pane" onKeyDown={onPaneKeyDown}>
      <CodePaneHeader
        path={path}
        rootLabel={rootLabel}
        onReveal={onReveal}
        previewable={previewable}
        view={view}
        viewLabels={isPlan ? PLAN_VIEW_LABELS : undefined}
        onView={setView}
        wordWrap={wordWrap}
        onToggleWrap={toggleWrap}
        changes={diff === 'head'}
        onToggleChanges={toggleChanges}
        preview={preview}
        onKeepOpen={keepOpen}
        onCopyLink={() =>
          void copyCodeLink(rootId, path, showPreview || diff !== null ? undefined : editor?.getPosition()?.lineNumber)
        }
        history={history}
      />
      <ExternalChangeBanner
        state={externalState}
        comparing={diskDiff !== undefined}
        onCompare={onCompare}
        onReload={onReload}
        onKeepMine={onKeepMine}
        onOverwrite={onOverwrite}
        onOpen={onOpenRenamed}
      />
      {verdict?.notice !== undefined ? (
        <p role="status" className="border-b border-border px-3 py-1.5 text-xs text-warning-foreground" data-testid="code-pane-invalid-plan">
          {showPreview && plan ? 'The file on disk is no longer a valid plan. Your unsaved edits are here. Export a copy to keep them.' : verdict.notice}
        </p>
      ) : null}
      {/* PAN-5290 C-D9: the editor bar on project and edit-workspace roots only. */}
      {isProjectRoot || rootRef?.kind === 'workspace' ? (
        <EditorBar rootId={rootId} deckKey={workspaceId} path={path} paneId={pane.paneId} onStale={markStale} />
      ) : null}
      {diff === 'head' || diskDiff !== undefined ? (
        <div className="min-h-0 flex-1" data-testid="code-pane-changes">
          <ChangesView
            key={diff ?? 'none'}
            rootId={rootId}
            path={path}
            modified={text ?? result.text ?? ''}
            original={diff === 'disk' ? diskDiff : undefined}
            wordWrap={wordWrap}
            readOnly={!writable}
            initialPosition={carriedPosition.current}
            onChange={save.onChange}
            onBlur={save.onBlur}
            onSaveShortcut={save.saveNow}
            onMount={onDiffMount}
          />
        </div>
      ) : showPreview && plan ? (
        <div className="min-h-0 flex-1" data-testid="code-pane-plan">
          <Suspense fallback={<Placeholder title="Loading…" testId="code-pane-loading" />}>
            <PlanPane
              rootId={rootId}
              path={path}
              plan={plan.plan}
              text={plan.text}
              writable={writable}
              // A tab in its own window is already there.
              onOpenWindow={
                workspaceId.startsWith(popoutDeckKey(''))
                  ? undefined
                  : (place) => void openPaneWindow(workspaceId, pane, { kind: 'pane' }, place)
              }
            />
          </Suspense>
        </div>
      ) : showPreview && viewerPreview ? (
        <div className="flex min-h-0 flex-1 flex-col" data-testid="code-pane-viewer">
          <Suspense fallback={<Placeholder title="Loading…" testId="code-pane-loading" />}>
            <FileViewer rootId={rootId} path={path} read={{ ...result, text: text ?? result.text }} wordWrap={wordWrap === 'on'} />
          </Suspense>
        </div>
      ) : showPreview ? (
        <div ref={previewRef} className="min-h-0 flex-1 overflow-auto" data-testid="code-pane-markdown">
          <DocLinkNavigatorProvider value={linkNavigator}>
            <MarkdownTab body={text ?? result.text ?? ''} docLocation={docLocation} />
          </DocLinkNavigatorProvider>
        </div>
      ) : (
        <div className="min-h-0 flex-1">
          <MonacoCodeEditor
            rootId={rootId}
            path={path}
            value={text ?? result.text ?? ''}
            wordWrap={wordWrap}
            readOnly={!writable}
            onChange={save.onChange}
            onBlur={save.onBlur}
            onSaveShortcut={save.saveNow}
            onToggleWrap={toggleWrap}
            onMount={setEditor}
          />
          {conversation ? <ChangedLineMarks editor={editor} rootId={rootId} path={path} conversation={conversation} dirty={dirty} /> : null}
        </div>
      )}
    </div>
  )
}
