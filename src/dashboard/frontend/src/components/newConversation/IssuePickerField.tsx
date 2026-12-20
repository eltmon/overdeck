/**
 * Linked-issue picker for the new-conversation options dialog (PAN-4486).
 * D10: it filters the dashboard store's issues client-side by a
 * case-insensitive substring of the identifier or title, showing the first 20.
 * The chosen identifier becomes the create request's `issueId`.
 */
import { useState } from 'react';
import { Search, X } from 'lucide-react';
import { issueMatches } from '../../lib/issueSearch';
import { selectIssues, useDashboardStore } from '../../lib/store';
import { cn } from '../../lib/utils';
import type { Issue } from '../../types';
import { useCombobox } from '../shared/useCombobox';
import styles from './IssuePickerField.module.css';

const MAX_MATCHES = 20;

export interface IssuePickerFieldProps {
  value: string | null;
  onChange: (id: string | null) => void;
  /** When set, ties the combobox's accessible name to an external label via aria-labelledby. */
  labelId?: string;
}

export function IssuePickerField({ value, onChange, labelId }: IssuePickerFieldProps) {
  const issues = useDashboardStore(selectIssues) as Issue[];
  const [text, setText] = useState('');
  const needle = text.trim().toLowerCase();
  const matches = issues.filter(issue => issueMatches(issue, needle)).slice(0, MAX_MATCHES);
  const { open, active, onTextChange, inputProps, listProps, optionProps } = useCombobox({
    count: matches.length,
    onChoose: index => {
      onChange(matches[index]!.identifier);
      setText('');
    },
  });

  if (value) {
    const selected = issues.find(issue => issue.identifier === value);
    return (
      <div className={styles.selected}>
        <span className={styles.selectedText}>{selected ? `${value} — ${selected.title}` : value}</span>
        <button type="button" className={styles.clear} aria-label="Clear linked issue" onClick={() => onChange(null)}>
          <X size={12} />
        </button>
      </div>
    );
  }

  return (
    <div className={styles.picker}>
      <span className={styles.lead} aria-hidden="true"><Search size={14} /></span>
      <input
        {...inputProps}
        type="text"
        aria-label="Link to an issue"
        aria-labelledby={labelId}
        className={styles.input}
        placeholder="Search issues"
        value={text}
        onChange={event => {
          setText(event.target.value);
          onTextChange();
        }}
      />
      {open && matches.length > 0 && (
        <ul {...listProps} className={styles.list}>
          {matches.map((issue, index) => (
            <li
              key={issue.identifier}
              {...optionProps(index)}
              className={cn(styles.option, index === active && styles.optionActive)}
            >
              <span className={styles.identifier}>{issue.identifier}</span>
              <span className={styles.title}>{issue.title}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
