/**
 * Page prompts drawn by Overdeck over the stream (PAN-6038, FR-6, FR-7, FR-8, FR-10; SPEC
 * `pane.prompt-dialog`, `pane.prompt-auth`). A screencast cannot show a page's JavaScript
 * dialogs, its HTTP sign-in, its file chooser or a link to another app, so the server holds them
 * and this component asks the controlling viewer. A watcher sees only that the page is waiting.
 * PAN-6219: a link the viewer clicked to an allow-listed dashboard route (`/bots`) is blocked in
 * the tab; the dashboard hand-off prompt offers to open that route in this dashboard instead.
 * Enter submits and Escape cancels; closing a prompt returns focus to what had it before. The password field is cleared once it is sent; the
 * credentials go to the tab only (NFR-3).
 */
import { dashboardHandoffPath, type BrowserStreamInput, type BrowserViewerOutput } from '@overdeck/contracts'
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'

import { uploadBrowserFiles, type BrowserStreamControl } from '../../../../lib/browserStream'
import styles from './BrowserPane.module.css'

export type BrowserFileChooserOffer = Omit<Extract<BrowserViewerOutput, { type: 'fileChooser' }>, 'type'>
export type BrowserExternalAppOffer = Omit<Extract<BrowserViewerOutput, { type: 'externalApp' }>, 'type'>
export type BrowserDashboardHandoffOffer = Omit<Extract<BrowserViewerOutput, { type: 'dashboardHandoff' }>, 'type'>

export interface BrowserPagePromptProps {
  readonly tabId: string
  readonly control: BrowserStreamControl | null
  readonly fileChooser: BrowserFileChooserOffer | null
  readonly externalApp: BrowserExternalAppOffer | null
  readonly dashboardHandoff: BrowserDashboardHandoffOffer | null
  readonly send: (input: BrowserStreamInput) => boolean
  /** The prompt was answered here (the server's next message confirms it). */
  readonly onFileChooserDone: () => void
  readonly onExternalAppDone: () => void
  readonly onDashboardHandoffDone: () => void
  /** Loads a dashboard path in this window; tests inject a spy. */
  readonly openDashboardPath?: (path: string) => void
  /** Reports an upload the server refused. */
  readonly onError?: (message: string) => void
}

const hostOf = (origin: string) => URL.parse(origin)?.host || origin || 'This page'

function PromptCard({ title, children, onSubmit, onCancel, caption }: {
  readonly title: string
  readonly children?: ReactNode
  readonly onSubmit: () => void
  readonly onCancel: () => void
  readonly caption?: string
}) {
  // Read during the first render, before this card's own autofocus moves focus to a button.
  const [returnFocus] = useState(() => document.activeElement)
  // A layout cleanup runs before the next prompt's autofocus, so a replacing prompt keeps focus.
  useLayoutEffect(
    () => () => {
      // Answering removes the card; give focus back (the stream view) so keys reach the page again.
      if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus()
    },
    [returnFocus],
  )
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      onCancel()
    } else if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault()
      onSubmit()
    }
  }
  return (
    <div className={styles.promptLayer}>
      <div className={styles.prompt} role="dialog" aria-modal="false" aria-label={title} onKeyDown={onKeyDown}>
        <div className={styles.promptTitle}>{title}</div>
        {children}
        {caption ? <div className={styles.promptCaption}>{caption}</div> : null}
      </div>
    </div>
  )
}

function DialogPrompt({ control, send }: { readonly control: BrowserStreamControl; readonly send: BrowserPagePromptProps['send'] }) {
  const dialog = control.dialog!
  const [text, setText] = useState(dialog.defaultValue)
  const answer = (accept: boolean) =>
    send({ type: 'dialog', accept, ...(accept && dialog.type === 'prompt' ? { promptText: text } : {}) })
  const says = `${dialog.origin ? hostOf(dialog.origin) : 'This page'} says`
  if (dialog.type === 'beforeunload') {
    return (
      <PromptCard title="Leave this page?" onSubmit={() => answer(true)} onCancel={() => answer(false)} caption="Overdeck draws this for the page; the page is waiting for your answer.">
        <p className={styles.promptText}>Changes you made may not be saved.</p>
        <div className={styles.promptActions}>
          <button type="button" className={styles.textButton} onClick={() => answer(false)}>
            Stay
          </button>
          <button type="button" className={styles.primaryButton} onClick={() => answer(true)} autoFocus>
            Leave
          </button>
        </div>
      </PromptCard>
    )
  }
  return (
    <PromptCard title={says} onSubmit={() => answer(true)} onCancel={() => answer(dialog.type === 'alert')} caption="Overdeck draws this for the page; the page is waiting for your answer.">
      <p className={styles.promptText}>{dialog.message}</p>
      {dialog.type === 'prompt' ? (
        <input className={styles.promptInput} aria-label="Answer" value={text} onChange={(event) => setText(event.target.value)} autoFocus />
      ) : null}
      <div className={styles.promptActions}>
        {dialog.type === 'alert' ? null : (
          <button type="button" className={styles.textButton} onClick={() => answer(false)}>
            Cancel
          </button>
        )}
        <button type="button" className={styles.primaryButton} onClick={() => answer(true)} autoFocus={dialog.type !== 'prompt'}>
          OK
        </button>
      </div>
    </PromptCard>
  )
}

function AuthPrompt({ control, send }: { readonly control: BrowserStreamControl; readonly send: BrowserPagePromptProps['send'] }) {
  const dialog = control.dialog!
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const authChallengeId = dialog.authChallengeId
  const signIn = () => {
    send({ type: 'dialog', accept: true, ...(authChallengeId ? { authChallengeId } : {}), username, password })
    setPassword('')
  }
  const cancel = () => send({ type: 'dialog', accept: false, ...(authChallengeId ? { authChallengeId } : {}) })
  return (
    <PromptCard title={`${hostOf(dialog.origin)} asks you to sign in`} onSubmit={signIn} onCancel={cancel} caption="The site uses HTTP sign-in. The answer goes to this tab only.">
      <p className={styles.promptText}>{dialog.message}</p>
      <label className={styles.promptLabel}>
        Username
        <input className={styles.promptInput} autoComplete="off" value={username} onChange={(event) => setUsername(event.target.value)} autoFocus />
      </label>
      <label className={styles.promptLabel}>
        Password
        <input className={styles.promptInput} type="password" autoComplete="off" value={password} onChange={(event) => setPassword(event.target.value)} />
      </label>
      <div className={styles.promptActions}>
        <button type="button" className={styles.textButton} onClick={cancel}>
          Cancel
        </button>
        <button type="button" className={styles.primaryButton} onClick={signIn}>
          Sign in
        </button>
      </div>
    </PromptCard>
  )
}

function FileChooserPrompt({ tabId, offer, onDone, onError }: {
  readonly tabId: string
  readonly offer: BrowserFileChooserOffer
  readonly onDone: () => void
  readonly onError?: (message: string) => void
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const upload = (files: ReadonlyArray<File>) => {
    onDone()
    void uploadBrowserFiles(tabId, offer.id, files).catch((error: unknown) =>
      onError?.(error instanceof Error ? error.message : 'Could not send the files to the page.'),
    )
  }
  return (
    <PromptCard title={offer.multiple ? 'The page asks for files' : 'The page asks for a file'} onSubmit={() => inputRef.current?.click()} onCancel={() => upload([])}>
      <input
        ref={inputRef}
        type="file"
        hidden
        aria-label={offer.multiple ? 'Files for the page' : 'File for the page'}
        accept={offer.accept || undefined}
        multiple={offer.multiple}
        onChange={(event) => upload([...(event.target.files ?? [])])}
      />
      <div className={styles.promptActions}>
        <button type="button" className={styles.textButton} onClick={() => upload([])}>
          Cancel
        </button>
        <button type="button" className={styles.primaryButton} onClick={() => inputRef.current?.click()} autoFocus>
          {offer.multiple ? 'Choose files…' : 'Choose file…'}
        </button>
      </div>
    </PromptCard>
  )
}

function ExternalAppPrompt({ offer, send, onDone }: {
  readonly offer: BrowserExternalAppOffer
  readonly send: BrowserPagePromptProps['send']
  readonly onDone: () => void
}) {
  const answer = (open: boolean) => {
    // D-14: the person is at this device, so the link opens here, not on the server.
    if (open) window.open(offer.url, '_blank', 'noopener')
    send({ type: 'externalApp', id: offer.id, open })
    onDone()
  }
  return (
    <PromptCard title={`This page wants to open a ${offer.scheme} link`} onSubmit={() => answer(true)} onCancel={() => answer(false)}>
      <p className={styles.promptUrl}>{offer.url}</p>
      <div className={styles.promptActions}>
        <button type="button" className={styles.textButton} onClick={() => answer(false)}>
          Cancel
        </button>
        <button type="button" className={styles.primaryButton} onClick={() => answer(true)} autoFocus>
          Open
        </button>
      </div>
    </PromptCard>
  )
}

const assignLocation = (path: string) => window.location.assign(path)

function DashboardHandoffPrompt({ offer, send, onDone, openPath }: {
  readonly offer: BrowserDashboardHandoffOffer
  readonly send: BrowserPagePromptProps['send']
  readonly onDone: () => void
  readonly openPath: (path: string) => void
}) {
  // D-9: the path is built from the route and platform ids, never from a URL the page supplied.
  const path = dashboardHandoffPath({ route: offer.route, connect: offer.connect })
  const answer = (open: boolean) => {
    send({ type: 'dashboardHandoff', id: offer.id, open })
    onDone()
    // D-8: a full load, so the route reads its own link the way it does in an ordinary browser.
    if (open) openPath(path)
  }
  return (
    <PromptCard title="This page links to Overdeck's Bots page" onSubmit={() => answer(true)} onCancel={() => answer(false)} caption="It opens in your dashboard, not in this tab.">
      <p className={styles.promptUrl}>{path}</p>
      <div className={styles.promptActions}>
        <button type="button" className={styles.textButton} onClick={() => answer(false)}>
          Cancel
        </button>
        <button type="button" className={styles.primaryButton} onClick={() => answer(true)} autoFocus>
          Open
        </button>
      </div>
    </PromptCard>
  )
}

export function BrowserPagePrompt({
  tabId,
  control,
  fileChooser,
  externalApp,
  dashboardHandoff,
  send,
  onFileChooserDone,
  onExternalAppDone,
  onDashboardHandoffDone,
  openDashboardPath = assignLocation,
  onError,
}: BrowserPagePromptProps) {
  const dialog = control?.dialog ?? null
  if (control?.controller !== 'you') {
    return dialog ? (
      <div className={styles.promptLayer}>
        <div className={styles.waiting} role="status">
          The page is waiting for the controlling viewer.
        </div>
      </div>
    ) : null
  }
  // The key resets a prompt's fields when a new dialog takes its place.
  if (dialog?.type === 'auth') return <AuthPrompt key={dialog.authChallengeId ?? 'auth'} control={control} send={send} />
  if (dialog) return <DialogPrompt key={`${dialog.type}:${dialog.message}:${dialog.defaultValue}`} control={control} send={send} />
  if (fileChooser) return <FileChooserPrompt key={fileChooser.id} tabId={tabId} offer={fileChooser} onDone={onFileChooserDone} {...(onError ? { onError } : {})} />
  if (externalApp) return <ExternalAppPrompt key={externalApp.id} offer={externalApp} send={send} onDone={onExternalAppDone} />
  if (dashboardHandoff) {
    return <DashboardHandoffPrompt key={dashboardHandoff.id} offer={dashboardHandoff} send={send} onDone={onDashboardHandoffDone} openPath={openDashboardPath} />
  }
  return null
}
