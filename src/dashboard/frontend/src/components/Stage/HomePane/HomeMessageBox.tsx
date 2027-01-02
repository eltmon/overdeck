import { useEffect, useState, type KeyboardEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ListPlus, MessageSquare, Plus } from 'lucide-react'
import { getHarnessBehavior, PROJECT_ISSUE_TITLE_MAX_CHARS } from '@overdeck/contracts'
import { getComposerRestoreTarget } from '../../../lib/composerStore'
import { navigateToIssue } from '../../AgentPillPopoverRow'
import { ComposerBody } from '../../chat/ComposerBody'
import { ComposerAttachButton, ComposerVoiceButton } from '../../chat/ComposerInputButtons'
import { composerPromptHint } from '../../chat/composerTriggers'
import { useImageLightboxStore } from '../../chat/ImageLightbox'
import { useFirstMessageComposer, type FirstMessageRequest } from '../../chat/useFirstMessageComposer'
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/feature-types'
import { useNewConversationDefaults } from '../../frame/deck/newConversationDefaults'
import { NewConversationControl } from '../../frame/NewConversationButton'
import { useCombobox } from '../../shared/useCombobox'
import { canCreateIssue, fetchIssueTracker, issueTrackerQueryKey } from './projectIssuesApi'
import { PLAN_AND_START } from '../../../lib/issueStateWords'
import { openIssuePlanDialog } from '../../../lib/planDialogStore'
import { openStartIssueDialog } from './startIssueDialogStore'
import { createRowLabel, type IssueOption, type IssueOutcome } from './startIssueOptions'
import { useProjectIssueOptions } from './useProjectIssueOptions'
import styles from './homeMessageBox.module.css'

export interface HomeMessageBoxProps {
  /** Where the text and the files are stored, one per deck. */
  draftKey: string
  /** The project the conversation is created in; undefined creates an unscoped one. */
  creationProjectKey?: string
  /** The project's name in the skill menu. */
  projectLabel?: string
  /** The registered project; undefined on a deck without issues. */
  projectKey?: string
  /** The project's issue prefixes and tree features, as Start an issue searches them. */
  prefixes: readonly string[]
  /** Whether a ticket's home is another project that shares the prefix (PAN-7807). */
  isElsewhere?: (issueId: string) => boolean
  features: readonly ProjectFeature[]
  /** A conversation is being created. */
  busy: boolean
  /** Why the last creation failed. */
  error: string | null
  /** Start a conversation; an empty request starts one without a first message. */
  onSend: (request: FirstMessageRequest) => void
  onCollapse: () => void
  /** The text was used for an issue: forget it and close. */
  onFinish: () => void
}

type Row = { kind: 'conversation' } | { kind: 'issue'; option: IssueOption } | { kind: 'create' }

const MAX_ISSUES = 5
const OUTCOME_WORDS: Record<IssueOutcome, string> = { open: 'Open', start: 'Start…', plan: PLAN_AND_START }

/** D-5: an issue has no field for files, so say what happens to them before a row is chosen. */
function filesStayLine(count: number): string {
  return `An issue can't take files. ${count === 1 ? 'The attached file stays' : `The ${count} attached files stay`} in this box.`
}

function sendLabel(row: Row, empty: boolean): string {
  if (row.kind === 'create') return 'Create issue…'
  if (row.kind === 'conversation') return empty ? 'New conversation' : 'Start conversation'
  const { issueId, outcome } = row.option
  if (outcome === 'open') return `Open ${issueId}`
  return outcome === 'start' ? `Start ${issueId}…` : `Plan and start ${issueId}…`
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
 *
 * PAN-7493 — it is a full composer: pictures, files, voice, `@`, `$` and `/`.
 * One list shows at a time: the issues give way to a menu and to a command.
 */
export function HomeMessageBox({
  draftKey, creationProjectKey, projectLabel, projectKey, prefixes, isElsewhere, features, busy, error, onSend, onCollapse, onFinish,
}: HomeMessageBoxProps) {
  const { model, harness } = useNewConversationDefaults()
  const composer = useFirstMessageComposer({
    draftKey, model, harness, projectKey: creationProjectKey, projectLabel, busy, onSubmit: onSend,
  })
  const { body, text, fileCount, sendDisabled } = composer
  const [menuOpen, setMenuOpen] = useState(false)

  const { editorRef } = composer.editor
  useEffect(() => {
    // The editor places its caret a moment later; take the focus now, so no key is lost.
    editorRef?.current?.getRootElement()?.focus({ preventScroll: true })
    getComposerRestoreTarget(draftKey)?.focusEnd()
  }, [draftKey, editorRef])

  const { data: tracker } = useQuery({
    queryKey: issueTrackerQueryKey(projectKey),
    queryFn: () => fetchIssueTracker(projectKey!),
    enabled: projectKey !== undefined,
    // A key or repository added since the last open must count.
    staleTime: 0,
  })
  // The list is for one line that can be a title; longer text is a message, and its arrow keys move the caret.
  const oneLine = text.trim()
  const searchable = projectKey !== undefined && !busy && !body.waiting && !menuOpen && !oneLine.startsWith('/')
    && oneLine.length >= 2 && oneLine.length <= PROJECT_ISSUE_TITLE_MAX_CHARS && !oneLine.includes('\n')
  const { options, hidden } = useProjectIssueOptions({ query: searchable ? oneLine : '', prefixes, features, isElsewhere })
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
      composer.submit()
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
    // The editor also reports a moved caret, which must not move the highlight.
    if (next !== text) combo.onTextChange()
    composer.editor.onChange?.(next)
  }

  // The list acts first; every key it leaves goes on to the editor, whose Enter sends.
  const onEditorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' && event.nativeEvent.isComposing) {
      // It confirms the input method's text, and must not send.
      event.stopPropagation()
      return
    }
    combo.inputProps.onKeyDown(event)
    // A held key repeats, also the Enter that opened the box from its button.
    if (event.key === 'Enter' && event.repeat && !event.shiftKey) event.preventDefault()
    if (event.defaultPrevented) event.stopPropagation()
  }

  const onBoxKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    // The options menu is a portal: its events reach this handler, but its Escape closes only the menu.
    if (!event.currentTarget.contains(event.target as Node)) return
    // The picture viewer closes on the window, after this handler.
    if (useImageLightboxStore.getState().image) return
    event.preventDefault()
    onCollapse()
  }

  const shownError = composer.error ?? error
  const toolbar = (
    <>
      {shownError !== null && <p role="alert" className={styles.error}>{shownError}</p>}
      <div className={styles.bar}>
        <ComposerAttachButton body={body} disabled={sendDisabled} />
        <NewConversationControl variant="options" projectKey={creationProjectKey} />
        {projectKey && (
          <button type="button" className={styles.startIssue} onClick={() => openStartIssueDialog({ projectKey })}>
            <ListPlus size={14} aria-hidden />
            Start an issue…
          </button>
        )}
        <span className={styles.space} />
        <ComposerVoiceButton body={body} disabled={sendDisabled} />
        <button
          type="button"
          className={styles.send}
          disabled={sendDisabled}
          // A press would blur the field and change the row before the click lands.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => run(row)}
        >
          <span>{sendLabel(row, oneLine === '' && fileCount === 0)}</span>
          <kbd aria-hidden>↵</kbd>
        </button>
      </div>
    </>
  )
  const suggestions = combo.open && rows.length > 0 && (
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
      {fileCount > 0 && rows.some((item) => item.kind !== 'conversation') && <p className={styles.unseen}>{filesStayLine(fileCount)}</p>}
    </div>
  )

  return (
    <div data-testid="home-message-box" onKeyDown={onBoxKeyDown}>
      <ComposerBody
        body={body}
        className={`${styles.box} field-frame`}
        attachInputTestId="home-message-attach-input"
        editor={{
          ...composer.editor,
          placeholder: composerPromptHint(
            {
              files: creationProjectKey !== undefined,
              skills: getHarnessBehavior(harness).capabilities.skillMention !== null,
              commands: true,
            },
            projectKey ? 'Ask anything, describe what to build, or type an issue ID or title' : 'Ask anything, or describe what to build',
          ),
          onChange: changeText,
          onMenuOpenChange: setMenuOpen,
          aria: {
            label: projectKey ? 'Start a conversation or an issue' : 'Start a conversation',
            autoComplete: combo.inputProps['aria-autocomplete'],
            controls: combo.inputProps['aria-controls'],
            activeDescendant: combo.inputProps['aria-activedescendant'],
          },
        }}
        editorFrame={{
          className: styles.field,
          onKeyDownCapture: onEditorKeyDown,
          onFocus: combo.inputProps.onFocus,
          onBlur: combo.inputProps.onBlur,
        }}
        canSendWithout={!composer.nothingToSend}
        onSendWithout={composer.submit}
        voice={composer.voice}
        toolbar={toolbar}
        below={suggestions}
      />
    </div>
  )
}
