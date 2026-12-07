/**
 * The omnibox key icon (PAN-6046 PRD §5.10, D-10): while a save offer is pending and its card is
 * hidden ("Not now", or this viewer does not control the tab), the key reopens it. Orca keeps the
 * offer reachable this way for 5 minutes; the server withdraws it after that.
 */
import { KeyRound } from 'lucide-react'

import { useBrowserCredentialsContext } from './useBrowserCredentials'
import styles from './BrowserCredentials.module.css'

export function BrowserPasswordKeyButton() {
  const credentials = useBrowserCredentialsContext()
  const prompt = credentials?.savePrompt
  if (!credentials || !prompt || (credentials.isController && credentials.promptOpen)) return null
  const label = `${prompt.mode === 'update' ? 'Update' : 'Save'} password for ${prompt.origin}`
  return (
    <button
      type="button"
      className={styles.keyButton}
      aria-label={label}
      title={credentials.isController ? label : 'Take control of the tab to save this password'}
      disabled={!credentials.isController}
      onClick={credentials.reopenSavePrompt}
    >
      <KeyRound size={14} aria-hidden="true" />
    </button>
  )
}
