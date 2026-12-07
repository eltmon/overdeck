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
  /** The one-line reason the last fill did not happen, for the field it was meant for. */
  readonly fillError: { readonly fieldToken: string; readonly reason: string } | null
  readonly passkey: BrowserPasskeyRequest | null
}

export interface BrowserCredentials extends BrowserCredentialsSnapshot {
  /** True while this viewer controls the tab: only the controller answers or fills. */
  readonly isController: boolean
  readonly send: (input: BrowserStreamInput) => boolean
  readonly onOutput: (output: BrowserViewerOutput) => void
  readonly answerSave: (action: BrowserPasswordSavePromptAction, username?: string) => void
  readonly reopenSavePrompt: () => void
}

const EMPTY = (tabId: string | null): BrowserCredentialsSnapshot => ({
  tabId,
  savePrompt: null,
  promptOpen: false,
  field: null,
  fillError: null,
  passkey: null,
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
      update((current) => ({ ...current, field: output.field, fillError: null }))
    } else if (output.type === 'passwordFillResult') {
      update((current) => ({
        ...current,
        fillError: output.ok || !current.field ? null : { fieldToken: current.field.fieldToken, reason: output.reason ?? 'field-gone' },
        field: output.ok ? null : current.field,
      }))
    } else if (output.type === 'passkeyRequest') {
      update((current) => ({ ...current, passkey: output.request }))
    } else if (output.type === 'control' && output.controller !== 'you') {
      // Only the controller sees the dropdown.
      update((current) => ({ ...current, field: null, fillError: null }))
    }
  }

  const answerSave = (action: BrowserPasswordSavePromptAction, username?: string) => {
    const prompt = snapshot.savePrompt
    if (!prompt) return
    send({ type: 'passwordSaveAnswer', promptId: prompt.promptId, action, ...(action === 'save' && username !== undefined ? { username } : {}) })
    // Save and Never close the offer (the server confirms with prompt: null); Not now only hides it.
    update((current) => (action === 'dismiss' ? { ...current, promptOpen: false } : { ...current, savePrompt: null, promptOpen: false }))
  }

  const reopenSavePrompt = () => update((current) => ({ ...current, promptOpen: current.savePrompt !== null }))

  return { ...snapshot, isController, send, onOutput, answerSave, reopenSavePrompt }
}
