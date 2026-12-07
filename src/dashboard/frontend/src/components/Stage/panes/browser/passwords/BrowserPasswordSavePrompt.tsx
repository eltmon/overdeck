// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/renderer/src/components/browser-pane/passwords/BrowserPasswordSaveButton.tsx @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: structure only: the approved pane.password-save card.
/**
 * The save-password card (PAN-6046 PRD §5.10, SPEC `pane.password-save`, D-17d): "Save password for
 * <origin>?" (or "Update password for …") anchored top-right over the stream, with an editable
 * username, the masked password, the profile line and Never / Not now / Save. Escape is Not now.
 * Shown to the controlling viewer only; others see the omnibox key icon.
 */
import { KeyRound } from 'lucide-react'
import { useState, type KeyboardEvent } from 'react'
import { toast } from 'sonner'

import paneStyles from '../BrowserPane.module.css'
import type { BrowserCredentials } from './useBrowserCredentials'
import styles from './BrowserCredentials.module.css'

export function BrowserPasswordSavePrompt({ credentials }: { readonly credentials: BrowserCredentials }) {
  const prompt = credentials.savePrompt
  const [username, setUsername] = useState(prompt?.username ?? '')
  if (!prompt) return null
  const title = `${prompt.mode === 'update' ? 'Update' : 'Save'} password for ${prompt.origin}?`
  const save = () => {
    credentials.answerSave('save', username)
    toast.success('Password saved')
  }
  const never = () => {
    credentials.answerSave('never')
    toast('Overdeck will not offer to save passwords for this site')
  }
  const notNow = () => credentials.answerSave('dismiss')
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      notNow()
    } else if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault()
      save()
    }
  }
  return (
    <div className={`${paneStyles.prompt} ${styles.anchored}`} role="dialog" aria-modal="false" aria-label={title} onKeyDown={onKeyDown}>
      <div className={`${paneStyles.promptTitle} ${styles.titleRow}`}>
        <KeyRound size={15} aria-hidden="true" />
        <span>
          {prompt.mode === 'update' ? 'Update' : 'Save'} password for <span className={styles.mono}>{prompt.origin}</span>?
        </span>
      </div>
      <label className={paneStyles.promptLabel}>
        Username
        <input className={paneStyles.promptInput} autoComplete="off" value={username} onChange={(event) => setUsername(event.target.value)} autoFocus />
      </label>
      <label className={paneStyles.promptLabel}>
        Password
        <span className={styles.masked} aria-label="Password hidden">
          ••••••••
        </span>
      </label>
      <div className={paneStyles.promptCaption}>Saved in the {prompt.profileName} profile on this machine.</div>
      <div className={paneStyles.promptActions}>
        <button type="button" className={`${paneStyles.textButton} ${styles.ghost}`} onClick={never}>
          Never
        </button>
        <button type="button" className={paneStyles.textButton} onClick={notNow}>
          Not now
        </button>
        <button type="button" className={paneStyles.primaryButton} onClick={save}>
          Save
        </button>
      </div>
    </div>
  )
}
