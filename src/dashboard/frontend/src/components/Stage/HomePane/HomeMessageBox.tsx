import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ListPlus, MessageSquare, Plus } from 'lucide-react'
import { PROJECT_ISSUE_TITLE_MAX_CHARS } from '@overdeck/contracts'
import { loadDraft, saveDraft } from '../../../lib/composerDraft'
import { navigateToIssue } from '../../AgentPillPopoverRow'
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/feature-types'
import { NewConversationControl } from '../../frame/NewConversationButton'
import { useCombobox } from '../../shared/useCombobox'
import { canCreateIssue, fetchIssueTracker, issueTrackerQueryKey } from './projectIssuesApi'
import { openIssuePlanDialog } from './startIssue'
import { openStartIssueDialog } from './startIssueDialogStore'
import { createRowLabel, type IssueOption, type IssueOutcome } from './startIssueOptions'
import { useProjectIssueOptions } from './useProjectIssueOptions'
import styles from './homeMessageBox.module.css'

export interface HomeMessageBoxProps {
  /** Where the typed text is stored, one per deck. */
  draftKey: string
  /** The project the conversation is created in; undefined creates an unscoped one. */
  creationProjectKey?: string
  /** The registered project; undefined on a deck without issues. */
  projectKey?: string
  /** The project's issue prefixes and tree features, as Start an issue searches them. */
  prefixes: readonly string[]
  features: readonly ProjectFeature[]
  /** A conversation is being created. */
  busy: boolean
  /** Why the last creation failed. */
  error: string | null
  onSend: (text: string) => void
  onCollapse: () => void
  /** The text was used for an issue: forget it and close. */
  onFinish: () => void
}

type Row = { kind: 'conversation' } | { kind: 'issue'; option: IssueOption } | { kind: 'create' }

const MAX_ISSUES = 5
const OUTCOME_WORDS: Record<IssueOutcome, string> = { open: 'Open', start: 'Start…', plan: 'Plan…' }

function sendLabel(row: Row, empty: boolean): string {
  if (row.kind === 'create') return 'Create issue…'
  if (row.kind === 'conversation') return empty ? 'New conversation' : 'Start conversation'
  const { issueId, outcome } = row.option
  if (outcome === 'open') return `Open ${issueId}`
  return outcome === 'start' ? `Start ${issueId}…` : `Plan ${issueId}…`
}

/** `text` with its first match of `needle` marked. */
function Marked({ text, needle }: { text: string; needle: string }) {
  const at = text.toLowerCase().indexOf(needle.toLowerCase())
  if (at < 0) return text
  const end = at + needle.length
  return <>{text.slice(0, at)}<mark className="match-mark">{text.slice(at, end)}</mark>{text.slice(end)}</>
}

/**
 * PAN-6899 — the message box New conversation opens in Home's header band.
 * Enter sends the text as a conversation's first message. While one line is
 * typed, a list also offers the project's matching issues and a new issue. An
 * issue ready to start goes to the Start an issue dialog first, so one key
 * press never starts an agent. The box keeps the text itself, so typing
 * renders nothing else of Home.
 */
export function HomeMessageBox({
  draftKey, creationProjectKey, projectKey, prefixes, features, busy, error, onSend, onCollapse, onFinish,
}: HomeMessageBoxProps) {
  const [text, setText] = useState(() => loadDraft(draftKey))
  const fieldRef = useRef<HTMLTextAreaElement>(null)

  useLayoutEffect(() => {
    const field = fieldRef.current
    field?.focus()
    field?.setSelectionRange(field.value.length, field.value.length)
  }, [])

  const { data: tracker } = useQuery({
    queryKey: issueTrackerQueryKey(projectKey),
    queryFn: () => fetchIssueTracker(projectKey!),
    enabled: projectKey !== undefined,
    // A key or repository added since the last open must count.
    staleTime: 0,
  })
  // The list is for one line that can be a title; longer text is a message, and its arrow keys move the caret.
  const oneLine = text.trim()
  const searchable = projectKey !== undefined && !busy
    && oneLine.length >= 2 && oneLine.length <= PROJECT_ISSUE_TITLE_MAX_CHARS && !oneLine.includes('\n')
  const { options, hidden } = useProjectIssueOptions({ query: searchable ? oneLine : '', prefixes, features })
  const rows: Row[] = searchable
    ? [
        { kind: 'conversation' },
        ...options.slice(0, MAX_ISSUES).map((option) => ({ kind: 'issue' as const, option })),
        ...(canCreateIssue(tracker) ? [{ kind: 'create' as const }] : []),
      ]
    : []
  const unseen = hidden + options.length - MAX_ISSUES

  const run = (chosen: Row) => {
    if (busy) return
    if (chosen.kind === 'conversation') {
      onSend(text)
      return
    }
    if (chosen.kind === 'create') {
      openStartIssueDialog({ projectKey, query: oneLine, create: true, onFinished: onFinish })
      return
    }
    const { issueId, outcome } = chosen.option
    if (outcome === 'start') {
      openStartIssueDialog({ projectKey, query: issueId, onFinished: onFinish })
      return
    }
    onFinish()
    if (outcome === 'open') navigateToIssue(issueId)
    else openIssuePlanDialog(issueId)
  }

  const combo = useCombobox({ multiline: true, count: rows.length, onChoose: (index) => run(rows[index]!) })
  // What Enter and the send button do now, and what the button says.
  const row: Row = (combo.open && rows[combo.active]) || { kind: 'conversation' }

  const changeText = (next: string) => {
    setText(next)
    saveDraft(draftKey, next)
    combo.onTextChange()
  }

  const onFieldKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    combo.inputProps.onKeyDown(event)
    if (event.defaultPrevented) return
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
        {...combo.inputProps}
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
        <button
          type="button"
          className={styles.send}
          disabled={busy}
          // A press would blur the field and change the row before the click lands.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => run(row)}
        >
          <span>{sendLabel(row, oneLine === '')}</span>
          <kbd aria-hidden>↵</kbd>
        </button>
      </div>
      {combo.open && rows.length > 0 && (
        <div className={styles.suggestions}>
          <ul {...combo.listProps} aria-label="Suggestions">
            {rows.map((item, index) => (
              <li
                key={item.kind === 'issue' ? item.option.issueId : item.kind}
                {...combo.optionProps(index)}
                className={styles.row}
                data-active={index === combo.active || undefined}
              >
                {item.kind === 'conversation' && (
                  <>
                    <MessageSquare size={14} aria-hidden />
                    <span className={styles.rowText}>Start a conversation: {oneLine}</span>
                    <kbd aria-hidden>↵</kbd>
                  </>
                )}
                {item.kind === 'issue' && (
                  <>
                    <span className={styles.rowId}><Marked text={item.option.issueId} needle={oneLine} /></span>
                    <span className={styles.rowText}><Marked text={item.option.title} needle={oneLine} /></span>
                    <span className={styles.rowHint}>{OUTCOME_WORDS[item.option.outcome]}</span>
                  </>
                )}
                {item.kind === 'create' && (
                  <>
                    <Plus size={14} aria-hidden />
                    <span className={styles.rowText}>{createRowLabel(oneLine, prefixes)}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
          {unseen > 0 && <p className={styles.unseen}>{unseen} more. Keep typing to narrow the list.</p>}
        </div>
      )}
    </div>
  )
}
