// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/renderer/src/components/settings/browser/passwords/BrowserPasswordEntryDialog.tsx @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: structure only: shared Modal.
/**
 * Add or edit a saved password (PAN-6046 PRD WI-20, D-17a): Site, Username, Password and Note. Add
 * posts the four fields; Edit sends only what changed, and its Password field starts empty (a new
 * value replaces the saved one). The note is a secret like the password, so Edit loads it through
 * the reveal route ("Show note"), behind the system-password dialog when there is no recent re-auth;
 * until then the note is left as saved.
 */
import { useState, type FormEvent } from 'react'
import type { BrowserPasswordEntrySummary } from '@overdeck/contracts'

import {
  BrowserPasswordsRouteError,
  useAddPassword,
  useEditPassword,
  useRevealPassword,
} from '../../../lib/browserPasswordsApi'
import { Modal } from '../../shared/Modal'
import formStyles from '../../shared/ModalForm.module.css'
import { SystemPasswordDialog } from '../../Stage/panes/browser/passwords/SystemPasswordDialog'

/** The dialog's copy for a refused add or edit. */
export function entryErrorMessage(error: unknown): string {
  if (error instanceof BrowserPasswordsRouteError) {
    if (error.code === 'duplicate') return 'This site already has a saved password for that username.'
    if (error.code === 'invalid_site') return 'Enter a site such as example.com or https://example.com.'
    if (error.code === 'invalid_password') return 'Enter a password.'
    return error.message
  }
  return 'Overdeck could not save the password.'
}

export interface PasswordEntryDialogProps {
  readonly profileId: string
  /** The entry to edit; absent to add one. */
  readonly entry?: BrowserPasswordEntrySummary
  readonly onClose: () => void
}

export function PasswordEntryDialog({ profileId, entry, onClose }: PasswordEntryDialogProps) {
  const [site, setSite] = useState(entry ? entry.origin : '')
  const [username, setUsername] = useState(entry?.username ?? '')
  const [password, setPassword] = useState('')
  const [note, setNote] = useState('')
  const [savedNote, setSavedNote] = useState<string | null>(entry ? null : '')
  const [askReauth, setAskReauth] = useState(false)
  const add = useAddPassword(profileId)
  const edit = useEditPassword(profileId)
  const reveal = useRevealPassword(profileId)
  const error = add.error ?? edit.error

  const loadNote = () => {
    if (!entry) return
    reveal.mutate(entry.id, {
      onSuccess: (result) => {
        setSavedNote(result.note)
        setNote(result.note)
      },
      onError: (failure) => {
        if (failure instanceof BrowserPasswordsRouteError && failure.code === 'reauth_required') setAskReauth(true)
      },
    })
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!entry) {
      add.mutate({ site, username, password, note }, { onSuccess: onClose })
      return
    }
    const changes = {
      ...(site !== entry.origin ? { site } : {}),
      ...(username !== entry.username ? { username } : {}),
      ...(password !== '' ? { password } : {}),
      ...(savedNote !== null && note !== savedNote ? { note } : {}),
    }
    if (Object.keys(changes).length === 0) return onClose()
    edit.mutate({ entryId: entry.id, edit: changes }, { onSuccess: onClose })
  }

  const busy = add.isPending || edit.isPending
  return (
    <>
      <Modal
        title={entry ? 'Edit saved password' : 'Add a password'}
        size="narrow"
        onClose={onClose}
        onSubmit={submit}
        pinned={
          error ? (
            <span role="alert" className={formStyles.error}>
              {entryErrorMessage(error)}
            </span>
          ) : null
        }
        footer={
          <>
            <button type="button" onClick={onClose} className={formStyles.button}>
              Cancel
            </button>
            <button type="submit" disabled={busy || site.trim() === '' || (!entry && password === '')} className={formStyles.primaryButton}>
              {entry ? 'Save' : 'Add'}
            </button>
          </>
        }
      >
        <div className={formStyles.form}>
          <div className={formStyles.field}>
            <label htmlFor="password-entry-site" className={formStyles.label}>
              Site
            </label>
            <input id="password-entry-site" className={formStyles.input} value={site} onChange={(event) => setSite(event.target.value)} autoFocus placeholder="example.com" />
          </div>
          <div className={formStyles.field}>
            <label htmlFor="password-entry-username" className={formStyles.label}>
              Username
            </label>
            <input id="password-entry-username" className={formStyles.input} autoComplete="off" value={username} onChange={(event) => setUsername(event.target.value)} />
          </div>
          <div className={formStyles.field}>
            <label htmlFor="password-entry-password" className={formStyles.label}>
              Password
            </label>
            <input
              id="password-entry-password"
              type="password"
              autoComplete="new-password"
              className={formStyles.input}
              value={password}
              placeholder={entry ? 'Leave empty to keep the saved password' : ''}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          <div className={formStyles.field}>
            <label htmlFor="password-entry-note" className={formStyles.label}>
              Note
            </label>
            {savedNote === null ? (
              <button type="button" className={formStyles.button} disabled={reveal.isPending} onClick={loadNote}>
                Show note
              </button>
            ) : (
              <textarea
                id="password-entry-note"
                className={formStyles.textarea}
                rows={2}
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            )}
          </div>
        </div>
      </Modal>
      {askReauth ? (
        <SystemPasswordDialog
          purpose="reveal"
          onVerified={() => {
            setAskReauth(false)
            loadNote()
          }}
          onCancel={() => setAskReauth(false)}
        />
      ) : null}
    </>
  )
}
