import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ListPlus } from 'lucide-react'
import { loadDraft, saveDraft } from '../../../lib/composerDraft'
import { NewConversationControl } from '../../frame/NewConversationButton'
import { openStartIssueDialog } from './startIssueDialogStore'
import styles from './homeMessageBox.module.css'

export interface HomeMessageBoxProps {
  /** Where the typed text is stored, one per deck. */
  draftKey: string
  /** The project the conversation is created in; undefined creates an unscoped one. */
  creationProjectKey?: string
  /** The registered project; undefined on a deck without issues. */
  projectKey?: string
  /** A conversation is being created. */
  busy: boolean
  /** Why the last creation failed. */
  error: string | null
  onSend: (text: string) => void
  onCollapse: () => void
}

/**
 * PAN-6899 — the message box New conversation opens in Home's header band.
 * Enter sends the text as a conversation's first message. The box keeps the
 * text itself, so typing renders nothing else of Home.
 */
export function HomeMessageBox({ draftKey, creationProjectKey, projectKey, busy, error, onSend, onCollapse }: HomeMessageBoxProps) {
  const [text, setText] = useState(() => loadDraft(draftKey))
  const fieldRef = useRef<HTMLTextAreaElement>(null)

  useLayoutEffect(() => {
    const field = fieldRef.current
    field?.focus()
    field?.setSelectionRange(field.value.length, field.value.length)
  }, [])

  const changeText = (next: string) => {
    setText(next)
    saveDraft(draftKey, next)
  }

  const onFieldKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    // A held key repeats, also the Enter that opened the box from its button.
    if (!event.repeat) onSend(text)
  }

  const onBoxKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    // The options menu is a portal: its events reach this handler, but its Escape closes only the menu.
    if (!event.currentTarget.contains(event.target as Node)) return
    event.preventDefault()
    onCollapse()
  }

  return (
    <div className={styles.box} data-testid="home-message-box" onKeyDown={onBoxKeyDown}>
      <textarea
        ref={fieldRef}
        className={styles.field}
        aria-label={projectKey ? 'Start a conversation or an issue' : 'Start a conversation'}
        placeholder={projectKey ? 'Ask anything, describe what to build, or type an issue ID or title' : 'Ask anything, or describe what to build'}
        value={text}
        // Not disabled: a disabled field loses focus.
        readOnly={busy}
        onChange={(event) => changeText(event.target.value)}
        onKeyDown={onFieldKeyDown}
      />
      {error !== null && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.bar}>
        <NewConversationControl variant="options" projectKey={creationProjectKey} />
        {projectKey && (
          <button type="button" className={styles.startIssue} onClick={() => openStartIssueDialog({ projectKey })}>
            <ListPlus size={14} aria-hidden />
            Start an issue…
          </button>
        )}
        <button type="button" className={styles.send} disabled={busy} onClick={() => onSend(text)}>
          {text.trim() === '' ? 'New conversation' : 'Start conversation'}
          <kbd aria-hidden>↵</kbd>
        </button>
      </div>
    </div>
  )
}
