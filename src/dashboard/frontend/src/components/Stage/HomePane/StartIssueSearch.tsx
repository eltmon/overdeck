import { Plus } from 'lucide-react'
import type { IssueState, ProjectIssueTrackerView } from '@overdeck/contracts'
import { openSettingsSection } from '../../../lib/settingsSection'
import { cn } from '../../../lib/utils'
import { IssuePeek } from '../../issue-detail/IssuePeek'
import { useWordsOf } from '../../issue-times/useWordsOf'
import form from '../../shared/ModalForm.module.css'
import { useCombobox } from '../../shared/useCombobox'
import { canCreateIssue, TRACKER_LABELS } from './projectIssuesApi'
import type { IssueOption, IssueRowState } from './startIssueOptions'

export interface StartIssueSearchProps {
  query: string
  onQueryChange: (query: string) => void
  placeholder: string
  options: readonly IssueOption[]
  /** How many matches the list leaves out. */
  hidden: number
  onChoose: (option: IssueOption, by: 'key' | 'mouse') => void
  /** What the project's tracker can do; undefined while it loads or when the read failed. */
  tracker: ProjectIssueTrackerView | undefined
  projectName: string
  createLabel: string
  onCreate: () => void
  /** Called before the Settings page opens. */
  onLeave: () => void
}

/** The state of an option, for an issue that the store has no state of yet, for example one whose agent just started. */
const LISTED: Record<IssueRowState, IssueState> = {
  planned: 'planned', 'not planned': 'backlog', 'in progress': 'working', 'in review': 'in-review',
}

/** One line that says why the list has no create row. The offer to use GitHub has its own notice. */
function NoCreateReason({ tracker, projectName, onLeave }: Pick<StartIssueSearchProps, 'projectName' | 'onLeave'> & { tracker: ProjectIssueTrackerView }) {
  if (tracker.status === 'unsupported') {
    return <p className={form.hint}>GitLab issues can&apos;t be created from Overdeck. Create the issue in GitLab, then start it here.</p>
  }
  if (tracker.status !== 'unavailable') return null
  if (tracker.reason !== 'tracker-auth') return <p className={form.hint}>No tracker is connected to {projectName}.</p>
  return (
    <p className={form.hint}>
      {tracker.tracker ? TRACKER_LABELS[tracker.tracker] : 'The tracker'} needs an API key. Add it in{' '}
      <a
        href="/settings#tracker-keys"
        className="text-foreground underline"
        onClick={(event) => {
          event.preventDefault()
          onLeave()
          openSettingsSection('tracker-keys')
        }}
      >
        Settings
      </a>.
    </p>
  )
}

/**
 * The search step of Start an issue (PAN-6887): a field and the always-visible
 * list of matching issues. The last option creates a new one.
 */
export function StartIssueSearch({
  query, onQueryChange, placeholder, options, hidden, onChoose, tracker, projectName, createLabel, onCreate, onLeave,
}: StartIssueSearchProps) {
  const wordsOf = useWordsOf()
  const canCreate = canCreateIssue(tracker)
  const { active, onTextChange, inputProps, listProps, optionProps } = useCombobox({
    inline: true,
    count: options.length + (canCreate ? 1 : 0),
    onChoose: (index, by) => {
      const option = options[index]
      if (option) onChoose(option, by)
      else onCreate()
    },
  })

  return (
    <div className="flex flex-col gap-3">
      <label className={form.field}>
        <span className={form.label}>Issue</span>
        <input
          {...inputProps}
          type="text"
          autoFocus
          autoComplete="off"
          className={form.input}
          placeholder={placeholder}
          value={query}
          onChange={(event) => {
            onQueryChange(event.target.value)
            onTextChange()
          }}
        />
      </label>
      <ul {...listProps} aria-label="Issues" className="m-0 flex max-h-[320px] list-none flex-col overflow-y-auto p-0">
        {options.map((option, index) => (
          <li
            key={option.issueId}
            {...optionProps(index)}
            className={cn(
              'grid shrink-0 cursor-pointer grid-cols-[92px_minmax(0,1fr)_auto] items-center gap-3 rounded-md px-2 py-1.5',
              index === active && 'bg-accent',
            )}
          >
            <IssuePeek issueId={option.issueId}>
              <span className="font-mono text-[12px] text-muted-foreground">{option.issueId}</span>
              <span className={cn('truncate text-[13px]', option.loaded ? 'text-foreground' : 'text-muted-foreground')}>{option.title}</span>
              <span className="text-right text-[12px] text-muted-foreground">{option.loaded || option.state ? wordsOf(option.issueId, option.state ? LISTED[option.state] : undefined).text : null}</span>
            </IssuePeek>
          </li>
        ))}
        {canCreate && (
          <li {...optionProps(options.length)} className="sticky bottom-0 shrink-0 cursor-pointer bg-[var(--surface-overlay,var(--popover))]">
            <span className={cn('flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-foreground', active === options.length && 'bg-accent')}>
              <Plus size={14} aria-hidden className="shrink-0 text-muted-foreground" />
              <span className="truncate">{createLabel}</span>
            </span>
          </li>
        )}
      </ul>
      {options.length === 0 && (
        <p className={form.hint}>{query.trim() ? 'No open issue matches.' : 'No issue is waiting to start.'}</p>
      )}
      {hidden > 0 && <p className={form.hint}>{hidden} more. Keep typing to narrow the list.</p>}
      {tracker && <NoCreateReason tracker={tracker} projectName={projectName} onLeave={onLeave} />}
    </div>
  )
}
