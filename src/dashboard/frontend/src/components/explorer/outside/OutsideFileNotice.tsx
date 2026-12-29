/**
 * The message for a file outside of your projects (PAN-7858). It names the real
 * path and lets a person open the file anyway, or allow its folder. The server
 * keeps the permission; `onAllowed` runs when the file may be read, also when it
 * was allowed already.
 */
import { useEffect, useRef, useState } from 'react'
import { parseOutsideRootId, settingsPathText, type OutsideFileState } from '@overdeck/contracts'
import { toast } from 'sonner'
import { copyPath } from '../../../lib/copyPath'
import { openInEditor, revealInFileManager, usePreferredEditor } from '../../../lib/openInEditor'
import { allowFileOnce, allowFolder, fetchOutsideFile, type AllowAnswer } from './outsideFiles'

export interface OutsideFileNoticeProps {
  /** An absolute path, or with `rootId` the path of a link in that explorer root. */
  path: string
  rootId?: string
  onAllowed(state: OutsideFileState): void
}

// At least 44 px high on a phone; a long folder name wraps inside its button.
const BUTTON =
  'min-h-11 max-w-full break-words rounded border px-3 py-1.5 text-left text-sm transition-colors sm:min-h-8 ' +
  'disabled:cursor-not-allowed disabled:opacity-50'
const PLAIN = `${BUTTON} border-border text-foreground hover:bg-accent`
const PRIMARY = `${BUTTON} border-primary bg-primary text-primary-foreground hover:opacity-90`

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function titleOf(state: OutsideFileState, inFolder: boolean): string {
  if (state.state === 'missing') return 'This file no longer exists'
  if (state.state === 'not-a-file') return 'This path is not a file'
  // A link in a project to a file in the home folder or in another project.
  return inFolder && state.place !== 'outside' ? 'This link leads out of its folder' : 'This file is outside of your projects'
}

/** Why the folder cannot be allowed. */
const NO_FOLDER = {
  disk: 'The file is at the top of a disk, so only this file can be allowed.',
  'holds-home': 'This folder also holds your home folder, so only this file can be allowed.',
} as const

/** The folder stays allowed until a person removes it, so say where. */
async function allowFolderAndSay(shown: OutsideFileState): Promise<AllowAnswer> {
  const answer = await allowFolder(shown)
  if (!answer.changed) toast.success(`The folder is allowed. To remove it, go to ${settingsPathText('security-outside-folders')}.`)
  return answer
}

export function OutsideFileNotice({ path, rootId, onAllowed }: OutsideFileNoticeProps) {
  const [state, setState] = useState<OutsideFileState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [changed, setChanged] = useState(false)
  const [busy, setBusy] = useState(false)
  const editor = usePreferredEditor()
  // The caller's latest callback; a new one does not ask the server again.
  const allowed = useRef(onAllowed)
  useEffect(() => {
    allowed.current = onAllowed
  })

  useEffect(() => {
    let cancelled = false
    fetchOutsideFile(path, rootId).then(
      (next) => {
        if (cancelled) return
        if (next.state === 'allowed') allowed.current(next)
        else setState(next)
      },
      (reason: unknown) => {
        if (!cancelled) setError(errorText(reason))
      },
    )
    return () => {
      cancelled = true
    }
  }, [path, rootId])

  const click = (act: (shown: OutsideFileState) => Promise<AllowAnswer>, shown: OutsideFileState) => {
    setBusy(true)
    setError(null)
    act(shown)
      .then((answer) => {
        if (!answer.changed) return onAllowed(answer.state)
        setState(answer.state)
        setChanged(true)
      })
      .catch((reason: unknown) => setError(errorText(reason)))
      .finally(() => setBusy(false))
  }

  if (!state) {
    return (
      <div className="p-6 text-sm text-muted-foreground" data-testid="outside-file-notice-loading">
        {error === null ? 'Looking at the file…' : <p role="alert" className="text-destructive">Couldn’t open file: {error}</p>}
      </div>
    )
  }

  const asks = state.state === 'ask' || state.state === 'allowed'
  const buttons = asks && state.mayAllow
  return (
    <div className="flex min-w-0 flex-col gap-3 p-6 text-sm text-foreground" data-testid="outside-file-notice">
      <h3 className="text-base font-medium">{titleOf(state, rootId !== undefined && parseOutsideRootId(rootId) === null)}</h3>
      <p className="break-all font-mono text-xs text-muted-foreground" data-testid="outside-file-path">{state.path}</p>
      {changed ? <p role="alert" className="text-warning-foreground">The file has changed. Check the path.</p> : null}
      {!changed && state.replaced ? <p className="text-warning-foreground">The file was replaced after you opened it.</p> : null}
      {asks ? <p>Overdeck opens it read only.</p> : null}
      {state.state === 'protected' ? <p>This file can hold keys or passwords. Overdeck does not show it.</p> : null}
      {buttons && state.noFolder ? <p className="text-muted-foreground">{NO_FOLDER[state.noFolder]}</p> : null}
      {error === null ? null : <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {buttons ? (
          <button type="button" className={PRIMARY} title="Until Overdeck restarts" disabled={busy} onClick={() => click(allowFileOnce, state)}>
            Open anyway
          </button>
        ) : null}
        {buttons && state.folder ? (
          <button type="button" className={PLAIN} title={state.folder.path} disabled={busy} onClick={() => click(allowFolderAndSay, state)}>
            Always allow the folder "{state.folder.name}"
          </button>
        ) : null}
        {editor && state.state !== 'missing' && state.state !== 'not-a-file' ? (
          <button type="button" className={PLAIN} onClick={() => openInEditor(state.path, editor.id)}>
            Open in {editor.label}
          </button>
        ) : null}
        <button
          type="button"
          className={PLAIN}
          onClick={() => void copyPath(state.path, 'full path')}
        >
          Copy path
        </button>
        {window.overdeckBridge && state.state !== 'missing' ? (
          <button type="button" className={PLAIN} onClick={() => revealInFileManager(state.path)}>
            Show in the file manager
          </button>
        ) : null}
      </div>
    </div>
  )
}
