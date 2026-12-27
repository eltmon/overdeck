import { useState } from 'react'
import { forgetDraftText, forgetFirstMessageDraft, hasFirstMessageDraft } from '../../../lib/firstMessageDraft'
import type { FirstMessageRequest } from '../../chat/useFirstMessageComposer'
import type { NewConversationRequest } from '../../frame/deck/postNewConversation'
import type { CreateConversationResult } from '../../frame/deck/useCreateConversation'

/** Creates a conversation in a project, or an unscoped one; `extras` carries the message's files or `/pan` command. */
export type CreateFromHome = (
  projectKey: string | undefined,
  message?: string,
  extras?: NewConversationRequest['extras'],
) => Promise<CreateConversationResult>

/**
 * PAN-6899 — what the header band needs to know about its message box: whether
 * it is open, whether a draft waits, and the state of the one creation. The
 * typed text stays in HomeMessageBox, so typing does not re-render Home.
 */
export function useHomeMessageBox({ deckKey, projectKey, onNewConversation }: {
  deckKey: string
  /** The project to create in; undefined creates an unscoped conversation. */
  projectKey: string | undefined
  onNewConversation?: CreateFromHome
}) {
  const draftKey = `project-home:${deckKey}`
  const [open, setOpen] = useState(false)
  const [hasDraft, setHasDraft] = useState(() => hasFirstMessageDraft(draftKey))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // True after a collapse: the New conversation button takes focus when it returns.
  const [returnFocus, setReturnFocus] = useState(false)

  const expand = () => {
    setError(null)
    setOpen(true)
  }
  // Refused while a conversation is being created, so its error always has a box to show in.
  const collapse = () => {
    if (busy) return
    setHasDraft(hasFirstMessageDraft(draftKey))
    setReturnFocus(true)
    setOpen(false)
  }
  const close = () => {
    setHasDraft(hasFirstMessageDraft(draftKey))
    setReturnFocus(false)
    setOpen(false)
  }
  /** The text was used for an issue: forget it and collapse. An issue can't take the files, so they stay (D-5). */
  const finishWithIssue = () => {
    forgetDraftText(draftKey)
    close()
  }
  const send = async ({ message, ...extras }: FirstMessageRequest) => {
    if (busy || !onNewConversation) return
    setBusy(true)
    setError(null)
    const result = Object.keys(extras).length > 0
      ? await onNewConversation(projectKey, message, extras)
      : await onNewConversation(projectKey, message)
    setBusy(false)
    if ('error' in result) {
      setError(result.error)
      return
    }
    // Home can be unmounted by now, so the draft goes first.
    forgetFirstMessageDraft(draftKey)
    close()
  }

  return { draftKey, open, hasDraft, busy, error, returnFocus, expand, collapse, finishWithIssue, send }
}
