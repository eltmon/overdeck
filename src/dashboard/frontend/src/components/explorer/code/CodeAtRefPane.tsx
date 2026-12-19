/**
 * Read-only commit tab (PAN-6706, FR-6, FR-9): one file of an explorer root
 * as it was at a full commit id, not the working copy.
 *
 * It reads once from `readFile(rootId, path, commit)` and shows the result
 * in a read-only Monaco editor keyed on (rootId, path, commit), so it never
 * shares a model with the working-copy tab of the same file. It mounts no
 * draft, no save path, no external-change detection, no editor bar, no
 * changed-line marks, no Changes view and no viewer: the file is always
 * text, fixed at one revision.
 */
import { useEffect, useRef, useState } from 'react'
import { shortCommitId, type ExplorerReadFileResult } from '@overdeck/contracts'
import { useStageDeck } from '../../Stage/StageDeckContext'
import styles from '../../Stage/stage.module.css'
import type { PaneWrapperProps } from '../../Stage/types'
import { useWorkDockStore } from '../../dock/workDockStore'
import { usePanesStore } from '../../../lib/panesStore'
import { explorerErrorCode, explorerErrorMessage, readFile } from '../explorer-rpc'
import { useRootLabel } from '../rootForConversation'
import { CodePaneHeader } from './CodePaneHeader'
import { MonacoCodeEditor, type CodeEditorInstance } from './MonacoCodeEditor'
import { isRootNotFound, StaleCodeTab } from './StaleCodeTab'

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'stale' }
  | { status: 'ready'; result: ExplorerReadFileResult }

function Placeholder({ title, hint, testId }: { title: string; hint?: string; testId: string }) {
  return (
    <div className={styles.placeholder} data-testid={testId}>
      <div className={styles.placeholderTitle}>{title}</div>
      {hint ? <div className={styles.placeholderHint}>{hint}</div> : null}
    </div>
  )
}

export interface CodeAtRefPaneProps {
  rootId: string
  path: string
  commit: string
  pane: PaneWrapperProps['pane']
  workspaceId: string
}

export function CodeAtRefPane({ rootId, path, commit, pane, workspaceId }: CodeAtRefPaneProps) {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [wordWrap, setWordWrap] = useState<'on' | 'off'>('on')
  const [editor, setEditor] = useState<CodeEditorInstance | null>(null)
  const rootLabel = useRootLabel(rootId) ?? rootId
  const deck = useStageDeck()

  useEffect(() => {
    let cancelled = false
    readFile(rootId, path, commit)
      .then((result) => {
        if (cancelled) return
        setLoad({ status: 'ready', result })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        if (isRootNotFound(error)) {
          setLoad({ status: 'stale' })
          return
        }
        const code = explorerErrorCode(error)
        const short = shortCommitId(commit)
        const message =
          code === 'REF_NOT_FOUND'
            ? `This checkout doesn't have commit ${short}.`
            : code === 'NOT_FOUND'
              ? `${path} doesn't exist at ${short}.`
              : explorerErrorMessage(error)
        setLoad({ status: 'error', message })
      })
    return () => {
      cancelled = true
    }
  }, [rootId, path, commit])

  // Reveal the line content search asked for, once per nonce (same pattern as CodePane).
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

  const openDock = deck?.openDock
  const onReveal = openDock
    ? () => {
        usePanesStore.getState().setActivePane(workspaceId, pane.paneId)
        const override = useWorkDockStore.getState().byDeck[workspaceId]?.rootOverride
        if (override !== undefined && override !== rootId) useWorkDockStore.getState().setRootOverride(workspaceId, rootId, pane.paneId)
        openDock({ tab: 'files', reveal: { rootId, path } })
      }
    : undefined

  if (load.status === 'stale') return <StaleCodeTab rootId={rootId} path={path} deckKey={workspaceId} paneId={pane.paneId} />
  if (load.status === 'loading') return <Placeholder title="Loading…" testId="code-pane-loading" />
  if (load.status === 'error') return <Placeholder title="Couldn’t open file" hint={load.message} testId="code-pane-error" />
  const { result } = load
  if (result.kind !== 'text') {
    return <Placeholder title="Can’t show this file" hint="This file isn't text." testId="code-at-ref-not-text" />
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-clip" data-testid="code-at-ref-pane">
      <CodePaneHeader
        path={path}
        rootLabel={rootLabel}
        previewable={false}
        view="edit"
        onView={() => {}}
        wordWrap={wordWrap}
        onToggleWrap={() => setWordWrap((w) => (w === 'on' ? 'off' : 'on'))}
        preview={false}
        onKeepOpen={() => {}}
        onReveal={onReveal}
        atCommit={commit}
      />
      <div className="min-h-0 flex-1">
        <MonacoCodeEditor
          rootId={rootId}
          path={path}
          value={result.text ?? ''}
          wordWrap={wordWrap}
          readOnly
          modelRef={commit}
          onChange={() => {}}
          onBlur={() => {}}
          onSaveShortcut={() => {}}
          onToggleWrap={() => setWordWrap((w) => (w === 'on' ? 'off' : 'on'))}
          onMount={setEditor}
        />
      </div>
    </div>
  )
}
