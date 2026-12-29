/**
 * One file of an `outside:` root, read only (PAN-7858): a tab of the deck, or the
 * body of the dialog (`OutsideFileHost`). It reads the file once. While nobody
 * allowed the file, it shows `OutsideFileNotice` and reads again after the click.
 *
 * It is not `CodePaneForFile`, because that pane watches, keeps drafts and saves,
 * and the server refuses all of this for an outside file.
 */
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import type { ExplorerReadFileResult } from '@overdeck/contracts'
import styles from '../../Stage/stage.module.css'
import { ChatMarkdown } from '../../chat/ChatMarkdown'
import { MonacoCodeEditor, type CodeEditorInstance } from '../code/MonacoCodeEditor'
import { isMarkdownPath } from '../code/CodePaneHeader'
import { explorerErrorCode, explorerErrorMessage, readFile } from '../explorer-rpc'
import { pickViewer } from '../viewers/viewer-router'
import { OutsideFileNotice } from './OutsideFileNotice'

const FileViewer = lazy(() => import('../viewers/FileViewer'))

type LoadState =
  | { status: 'loading' }
  | { status: 'ask' }
  | { status: 'error'; message: string }
  | { status: 'ready'; result: ExplorerReadFileResult }

export interface OutsideFileViewProps {
  /** `outside:<folder>` */
  rootId: string
  /** The file name in that folder. */
  path: string
  line?: number
  /** Changes with each request to show `line`. */
  revealNonce?: number
  /** In the dialog Markdown is rendered, and text uses the large-text viewer: Monaco works badly on a phone. */
  inDialog?: boolean
}

function Placeholder({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className={styles.placeholder} data-testid="outside-file-placeholder">
      <div className={styles.placeholderTitle}>{title}</div>
      {hint ? <div className={styles.placeholderHint}>{hint}</div> : null}
    </div>
  )
}

export function OutsideFileView({ rootId, path, line, revealNonce, inDialog = false }: OutsideFileViewProps) {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    readFile(rootId, path).then(
      (result) => {
        if (!cancelled) setLoad({ status: 'ready', result })
      },
      (error: unknown) => {
        if (cancelled) return
        const code = explorerErrorCode(error)
        if (code === 'OUTSIDE_NOT_ALLOWED') setLoad({ status: 'ask' })
        else setLoad({ status: 'error', message: code === 'NOT_FOUND' ? 'This file no longer exists.' : explorerErrorMessage(error) })
      },
    )
    return () => {
      cancelled = true
    }
  }, [rootId, path, attempt])

  if (load.status === 'loading') return <Placeholder title="Loading…" />
  if (load.status === 'error') return <Placeholder title="Couldn’t open file" hint={load.message} />
  if (load.status === 'ask') {
    const readAgain = () => {
      setLoad({ status: 'loading' })
      setAttempt((n) => n + 1)
    }
    return <OutsideFileNotice rootId={rootId} path={path} onAllowed={readAgain} />
  }
  return (
    <div className={`flex min-h-0 min-w-0 flex-col overflow-clip ${inDialog ? 'h-[70vh]' : 'h-full'}`} data-testid="outside-file-view">
      <p role="status" className="border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
        Read only, outside of your projects
      </p>
      <OutsideFileBody rootId={rootId} path={path} read={load.result} line={line} revealNonce={revealNonce} inDialog={inDialog} />
    </div>
  )
}

function OutsideFileBody({ rootId, path, read, line, revealNonce, inDialog }: OutsideFileViewProps & { read: ExplorerReadFileResult }) {
  const isText = pickViewer(path, read).kind === 'text'
  if (isText && inDialog && isMarkdownPath(path)) {
    return (
      <div className="min-h-0 flex-1 overflow-auto p-4" data-testid="outside-file-markdown">
        <ChatMarkdown text={read.text ?? ''} variant="document" />
      </div>
    )
  }
  if (isText && !inDialog) return <OutsideFileText rootId={rootId} path={path} text={read.text ?? ''} line={line} revealNonce={revealNonce} />
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Suspense fallback={<Placeholder title="Loading…" />}>
        <FileViewer rootId={rootId} path={path} read={isText ? { ...read, kind: 'large-text' } : read} />
      </Suspense>
    </div>
  )
}

function OutsideFileText({ rootId, path, text, line, revealNonce }: { rootId: string; path: string; text: string; line?: number; revealNonce?: number }) {
  const [wordWrap, setWordWrap] = useState<'on' | 'off'>('on')
  const [editor, setEditor] = useState<CodeEditorInstance | null>(null)
  const revealed = useRef<number | undefined | null>(null)
  useEffect(() => {
    if (!editor || line === undefined || revealed.current === revealNonce) return
    revealed.current = revealNonce
    editor.setPosition({ lineNumber: line, column: 1 })
    editor.revealLineInCenter(line)
    editor.focus()
  }, [editor, line, revealNonce])
  return (
    <div className="min-h-0 flex-1">
      <MonacoCodeEditor
        rootId={rootId}
        path={path}
        value={text}
        wordWrap={wordWrap}
        readOnly
        onChange={() => {}}
        onBlur={() => {}}
        onSaveShortcut={() => {}}
        onToggleWrap={() => setWordWrap((w) => (w === 'on' ? 'off' : 'on'))}
        onMount={setEditor}
      />
    </div>
  )
}
