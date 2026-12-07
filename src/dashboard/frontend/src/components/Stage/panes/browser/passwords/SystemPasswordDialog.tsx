/**
 * "Enter your system password" (PAN-6046 PRD §5.10, D-9, D-17c): the password of the OS user that
 * runs the Overdeck server, checked on the server before a saved password is shown, copied or (when
 * the setting is on) filled. Built on the shared Modal. A wrong password keeps the dialog open; the
 * password is cleared after each attempt and never leaves this dialog except to the re-auth route.
 */
import { useState, type FormEvent } from 'react'

import {
  BrowserPasswordsRouteError,
  useBrowserPasswordsStatus,
  useReauthBrowserPasswords,
} from '../../../../../lib/browserPasswordsApi'
import { Modal } from '../../../../shared/Modal'
import paneStyles from '../BrowserPane.module.css'

/** The dialog's line for a refused re-auth (§5.10). */
export function reauthFailureMessage(error: unknown): string {
  if (error instanceof BrowserPasswordsRouteError) {
    if (error.code === 'reauth_wrong') return 'That password is not right.'
    if (error.code === 'reauth_locked') {
      const seconds = typeof error.extra.retryAfterSeconds === 'number' ? error.extra.retryAfterSeconds : 60
      return `Too many attempts. Try again in ${seconds} seconds.`
    }
    if (error.code === 'reauth_unavailable' || error.code === 'person_only') return error.message
  }
  return 'Overdeck could not check the password on this machine.'
}

export interface SystemPasswordDialogProps {
  readonly purpose: 'reveal' | 'fill'
  /** The tab a fill is for; its ticket works only there. */
  readonly tabId?: string
  /** The server accepted the password; `fillTicket` is set for a fill. */
  readonly onVerified: (fillTicket: string | null) => void
  readonly onCancel: () => void
}

export function SystemPasswordDialog({ purpose, tabId, onVerified, onCancel }: SystemPasswordDialogProps) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const reauth = useReauthBrowserPasswords()
  const status = useBrowserPasswordsStatus()
  const machine = status.data?.machine ?? 'this machine'

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (reauth.isPending) return
    const attempt = password
    setPassword('')
    reauth.mutate(
      { password: attempt, purpose, ...(tabId ? { tabId } : {}) },
      {
        onSuccess: (result) => onVerified(result.fillTicket ?? null),
        onError: (failure) => setError(reauthFailureMessage(failure)),
      },
    )
  }

  return (
    <Modal
      title="Enter your system password"
      size="narrow"
      onClose={onCancel}
      onSubmit={submit}
      pinned={
        error ? (
          <div role="alert" className={paneStyles.promptCaption}>
            {error}
          </div>
        ) : null
      }
      footer={
        <>
          <button type="button" className={paneStyles.textButton} onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className={paneStyles.primaryButton} disabled={reauth.isPending || password === ''}>
            Continue
          </button>
        </>
      }
    >
      <p className={paneStyles.promptText}>
        Overdeck asks for the password of your user account on {machine} before it shows, copies or fills a saved password.
      </p>
      <label className={paneStyles.promptLabel}>
        System password
        <input
          className={paneStyles.promptInput}
          type="password"
          autoComplete="off"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoFocus
        />
      </label>
    </Modal>
  )
}
