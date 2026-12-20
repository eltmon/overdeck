import { useState } from 'react'
import { clearDraft, loadDraft } from '../../../lib/composerDraft'
import type { CreateConversationResult } from '../../frame/deck/useCreateConversation'

/**
 * PAN-6899 — what the header band needs to know about its message box: whether
 * it is open, whether a draft waits, and the state of the one creation. The
 * typed text stays in HomeMessageBox, so typing does not re-render Home.
 */
export function useHomeMessageBox({ deckKey, projectKey, onNewConversation }: {
  deckKey: string
  /** The project to create in; undefined creates an unscoped conversation. */
  projectKey: string | undefined
  onNewConversation?: (projectKey: string | undefined, message?: string) => Promise<CreateConversationResult>
}) {
  const draftKey = `project-home:${deckKey}`
  const readHasDraft = () => loadDraft(draftKey).trim() !== ''
  const [open, setOpen] = useState(false)
  const [hasDraft, setHasDraft] = useState(readHasDraft)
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
    setHasDraft(readHasDraft())
    setReturnFocus(true)
    setOpen(false)
  }
  /** The text was used: forget it and collapse. Home can be unmounted by now, so the draft goes first. */
  const finish = () => {
    clearDraft(draftKey)
    setHasDraft(false)
    setReturnFocus(false)
    setOpen(false)
  }
  const send = async (text: string) => {
    if (busy || !onNewConversation) return
    setBusy(true)
    setError(null)
    const result = await onNewConversation(projectKey, text.trim() || undefined)
    setBusy(false)
    if ('error' in result) setError(result.error)
    else finish()
  }

  return { draftKey, open, hasDraft, busy, error, returnFocus, expand, collapse, finish, send }
}
