import { cn } from '../../../lib/utils'
import form from '../../shared/ModalForm.module.css'
import { useCombobox } from '../../shared/useCombobox'
import type { IssueOption } from './startIssueOptions'

export interface StartIssueSearchProps {
  query: string
  onQueryChange: (query: string) => void
  placeholder: string
  options: readonly IssueOption[]
  /** How many matches the list leaves out. */
  hidden: number
  onChoose: (option: IssueOption, by: 'key' | 'mouse') => void
}

/** The search step of Start an issue (PAN-6887): a field and the always-visible list of matching issues. */
export function StartIssueSearch({ query, onQueryChange, placeholder, options, hidden, onChoose }: StartIssueSearchProps) {
  const { active, onTextChange, inputProps, listProps, optionProps } = useCombobox({
    inline: true,
    count: options.length,
    onChoose: (index, by) => onChoose(options[index]!, by),
  })

  return (
    <div className="flex flex-col gap-3 pb-3">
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
            <span className="font-mono text-[12px] text-muted-foreground">{option.issueId}</span>
            <span className={cn('truncate text-[13px]', option.loaded ? 'text-foreground' : 'text-muted-foreground')}>{option.title}</span>
            <span className="text-right text-[12px] text-muted-foreground">{option.state}</span>
          </li>
        ))}
      </ul>
      {options.length === 0 && (
        <p className={form.hint}>{query.trim() ? 'No open issue matches.' : 'No issue is waiting to start.'}</p>
      )}
      {hidden > 0 && <p className={form.hint}>{hidden} more. Keep typing to narrow the list.</p>}
    </div>
  )
}
