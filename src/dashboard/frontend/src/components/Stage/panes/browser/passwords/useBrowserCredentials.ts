// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/renderer/src/components/browser-pane/passwords/browser-password-page-store.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
// upstream: src/renderer/src/components/browser-pane/assemble-chrome/feedback/browser-passkey-request-state.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: structure only: one hook over the stream outputs.
/**
 * Saved passwords and passkeys in the browser pane (PAN-6046 PRD §5.10, D-10, D-16). One hook holds
 * what the stream says about credentials on the shown tab: the pending save prompt (person viewers
 * only), the focused login field and its suggestions (the controller only), the last fill failure
 * and the pending passkey request (every viewer). `BrowserPane` passes every output to `onOutput`
 * and provides the value through `BrowserCredentialsContext`, so the omnibox can show the key icon.
 *
 * The save prompt's password never reaches the dashboard; the prompt carries the origin, username
 * and profile name only. "Not now" hides the card and leaves the key icon, which reopens it until
 * the server withdraws the prompt (5 minutes after it was made).
 */
import type {
  BrowserPasskeyRequest,
  BrowserPasswordFieldState,
  BrowserPasswordRect,
  BrowserPasswordSavePrompt,
  BrowserPasswordSavePromptAction,
  BrowserStreamInput,
  BrowserViewerOutput,
} from '@overdeck/contracts'
import { createContext, useContext, useState } from 'react'

import type { BrowserStreamControl } from '../../../../../lib/browserStream'

export interface BrowserCredentialsSnapshot {
  readonly tabId: string | null
  readonly savePrompt: BrowserPasswordSavePrompt | null
  /** False after "Not now": the card is hidden and the key icon reopens it. */
  readonly promptOpen: boolean
  readonly field: BrowserPasswordFieldState | null
  /**
   * The one-line reason the last fill did not happen, with the box of the field it was meant for.
   * It outlives the field: the page script closes the field right after refusing a fill (FR-4).
   */
  readonly fillError: {
    readonly requestId: string
    readonly fieldToken: string
    readonly reason: string
    readonly rect: BrowserPasswordRect
  } | null
  readonly passkey: BrowserPasskeyRequest | null
  /** The highlighted fill-dropdown row. */
  readonly highlight: number
  /** A fill that needs the system password first (D-9); the dialog asks, then resends it with the ticket. */
  readonly reauthFill: PendingFill | null
}

export interface BrowserCredentials extends BrowserCredentialsSnapshot {
  /** True while this viewer controls the tab: only the controller answers or fills. */
  readonly isController: boolean
  readonly send: (input: BrowserStreamInput) => boolean
  readonly onOutput: (output: BrowserViewerOutput) => void
  readonly answerSave: (action: BrowserPasswordSavePromptAction, username?: string) => void
  readonly reopenSavePrompt: () => void
  /** Fills a saved login into the focused field; `fillTicket` comes from a fill re-auth. */
  readonly fill: (entryId: string, fillTicket?: string) => void
  /** Escape in the dropdown, or a click away. */
  readonly dismissField: () => void
  readonly setHighlight: (index: number) => void
  /** Ends the system-password step: resend the fill with a ticket, or drop it (null). */
  readonly finishReauth: (fillTicket: string | null) => void
  /** BrowserStreamView's key hook: true when the dropdown took the key, so it does not reach the page. */
  readonly onKeyIntercept: (event: { readonly key: string }) => boolean
}

interface PendingFill {
  readonly fieldToken: string
  readonly entryId: string
  readonly rect: BrowserPasswordRect
}

/** §5.10: the one line under the field when a fill did not happen. */
export function fillFailureMessage(reason: string): string {
  switch (reason) {
    case 'field-gone':
    case 'not-visible':
      return 'That field is no longer on the page.'
    case 'not-editable':
      return 'That field cannot be edited.'
    case 'username-mismatch':
      return 'This form is for another account.'
    case 'origin-changed':
      return 'The page changed. Try again.'
    default:
      return 'Saved passwords are not available on this machine.'
  }
}

/** How long the fill failure line stays. */
export const FILL_ERROR_MS = 6_000

let fillSequence = 0
const nextRequestId = () => `fill-${Date.now().toString(36)}-${(fillSequence += 1)}`

const EMPTY = (tabId: string | null): BrowserCredentialsSnapshot => ({
  tabId,
  savePrompt: null,
  promptOpen: false,
  field: null,
  fillError: null,
  passkey: null,
  highlight: 0,
  reauthFill: null,
})

export const BrowserCredentialsContext = createContext<BrowserCredentials | null>(null)

export const useBrowserCredentialsContext = () => useContext(BrowserCredentialsContext)

export function useBrowserCredentials({
  send,
  control,
  tabId,
}: {
  readonly send: (input: BrowserStreamInput) => boolean
  readonly control: BrowserStreamControl | null
  readonly tabId: string | null
}): BrowserCredentials {
  const [stored, setStored] = useState<BrowserCredentialsSnapshot>(() => EMPTY(tabId))
  // The fills sent and not yet answered, so a `reauth-required` answer knows what to resend.
  const [pendingFill] = useState(() => new Map<string, PendingFill>())
  // A tab change starts empty; the server re-sends a pending prompt to the new stream on attach.
  const snapshot = stored.tabId === tabId ? stored : EMPTY(tabId)
  const isController = control?.controller === 'you'
  const update = (change: (current: BrowserCredentialsSnapshot) => BrowserCredentialsSnapshot) =>
    setStored((current) => change(current.tabId === tabId ? current : EMPTY(tabId)))

  const onOutput = (output: BrowserViewerOutput) => {
    if (output.type === 'passwordSavePrompt') {
      update((current) => ({
        ...current,
        savePrompt: output.prompt,
        // A new offer opens the card; the same offer re-sent (reattach) keeps its hidden state.
        promptOpen: output.prompt !== null && (current.savePrompt?.promptId !== output.prompt.promptId || current.promptOpen),
      }))
    } else if (output.type === 'passwordField') {
      // A closed field keeps the failure line of the fill just refused; a newly focused one clears it.
      update((current) => ({ ...current, field: output.field, fillError: output.field ? null : current.fillError, highlight: 0 }))
    } else if (output.type === 'passwordFillResult') {
      const pending = pendingFill.get(output.requestId)
      pendingFill.delete(output.requestId)
      if (!output.ok && output.reason !== 'reauth-required') {
        // The failure line fades: clear it unless a newer failure replaced it.
        const { requestId } = output
        setTimeout(
          () => update((current) => (current.fillError?.requestId === requestId ? { ...current, fillError: null } : current)),
          FILL_ERROR_MS,
        )
      }
      update((current) => {
        if (output.ok) return { ...current, field: null, fillError: null }
        if (output.reason === 'reauth-required' && pending) return { ...current, reauthFill: pending }
        const failed = pending ?? (current.field ? { fieldToken: current.field.fieldToken, rect: current.field.rect } : null)
        return {
          ...current,
          fillError: failed
            ? { requestId: output.requestId, fieldToken: failed.fieldToken, reason: output.reason ?? 'field-gone', rect: failed.rect }
            : null,
        }
      })
    } else if (output.type === 'passkeyRequest') {
      update((current) => ({ ...current, passkey: output.request }))
    } else if (output.type === 'control' && output.controller !== 'you') {
      // Only the controller sees the dropdown.
      update((current) => ({ ...current, field: null, fillError: null, reauthFill: null }))
    }
  }

  const fill = (entryId: string, fillTicket?: string) => {
    const field = snapshot.field ?? snapshot.reauthFill
    if (!field || !isController) return
    const requestId = nextRequestId()
    pendingFill.set(requestId, { fieldToken: field.fieldToken, entryId, rect: field.rect })
    update((current) => ({ ...current, fillError: null }))
    send({ type: 'passwordFill', requestId, fieldToken: field.fieldToken, entryId, ...(fillTicket ? { fillTicket } : {}) })
  }

  const dismissField = () => {
    const field = snapshot.field
    if (!field) return
    send({ type: 'passwordFieldDismiss', fieldToken: field.fieldToken })
    update((current) => ({ ...current, field: null, fillError: null }))
  }

  const finishReauth = (fillTicket: string | null) => {
    const pending = snapshot.reauthFill
    update((current) => ({ ...current, reauthFill: null }))
    if (pending && fillTicket) fill(pending.entryId, fillTicket)
  }

  const setHighlight = (index: number) => update((current) => ({ ...current, highlight: index }))

  const onKeyIntercept = (event: { readonly key: string }) => {
    const suggestions = snapshot.field?.suggestions ?? []
    if (!isController || suggestions.length === 0 || snapshot.reauthFill) return false
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const step = event.key === 'ArrowDown' ? 1 : -1
      setHighlight((snapshot.highlight + step + suggestions.length) % suggestions.length)
      return true
    }
    if (event.key === 'Enter') {
      const entry = suggestions[snapshot.highlight] ?? suggestions[0]
      if (entry) fill(entry.entryId)
      return true
    }
    if (event.key === 'Escape') {
      dismissField()
      return true
    }
    return false
  }

  const answerSave = (action: BrowserPasswordSavePromptAction, username?: string) => {
    const prompt = snapshot.savePrompt
    if (!prompt) return
    send({ type: 'passwordSaveAnswer', promptId: prompt.promptId, action, ...(action === 'save' && username !== undefined ? { username } : {}) })
    // Save and Never close the offer (the server confirms with prompt: null); Not now only hides it.
    update((current) => (action === 'dismiss' ? { ...current, promptOpen: false } : { ...current, savePrompt: null, promptOpen: false }))
  }

  const reopenSavePrompt = () => update((current) => ({ ...current, promptOpen: current.savePrompt !== null }))

  return {
    ...snapshot,
    isController,
    send,
    onOutput,
    answerSave,
    reopenSavePrompt,
    fill,
    dismissField,
    setHighlight,
    finishReauth,
    onKeyIntercept,
  }
}
