/** PAN-7684: what can be done with the selected projects. Nothing here merges, closes or deletes anything. */
import { useState, type FormEvent } from 'react';
import { MAX_PROJECT_TAG_LENGTH, type ProjectChange } from '@overdeck/contracts';

import { cn } from '../../lib/utils';
import { BUTTON_CLASS, FIELD_CLASS } from './ProjectFilters';

export interface SelectionBarProps {
  selected: number;
  /** How many of them the filter hides. */
  notShown: number;
  /** Every tag there is, offered while typing a new one. */
  knownTags: readonly string[];
  /** The tags of the selected projects. */
  ownTags: readonly string[];
  onChange: (change: ProjectChange) => void;
  onClear: () => void;
}

export function SelectionBar({ selected, notShown, knownTags, ownTags, onChange, onClear }: SelectionBarProps) {
  const [open, setOpen] = useState<'tag' | 'more' | null>(null);
  const [tag, setTag] = useState('');
  const addTag = (event: FormEvent) => {
    event.preventDefault();
    if (!tag.trim()) return;
    onChange({ kind: 'tag', tag: tag.trim() });
    setTag('');
    setOpen(null);
  };
  const toggle = (part: 'tag' | 'more') => setOpen(open === part ? null : part);

  return (
    <div role="toolbar" aria-label="Selected projects" data-testid="projects-selection" className="sticky bottom-3 z-20 mt-3 flex flex-wrap items-center gap-2 rounded-md border border-border bg-popover p-2 text-[13px] shadow-overlay">
      <span role="status" className="mr-1 text-foreground">{selected} selected{notShown > 0 && `, ${notShown} not shown`}</span>
      <button type="button" className={BUTTON_CLASS} onClick={() => onChange({ kind: 'star' })}>Star</button>
      <button type="button" className={BUTTON_CLASS} aria-expanded={open === 'tag'} onClick={() => toggle('tag')}>Add a tag</button>
      <button
        type="button"
        className={BUTTON_CLASS}
        title="No checks, automatic merges, reviews or close-outs there until you wake them"
        onClick={() => onChange({ kind: 'sleep' })}
      >
        Put to sleep
      </button>
      <button type="button" className={BUTTON_CLASS} onClick={() => onChange({ kind: 'wake' })}>Wake up</button>
      <button type="button" className={BUTTON_CLASS} aria-expanded={open === 'more'} onClick={() => toggle('more')}>More</button>
      <button type="button" className={cn(BUTTON_CLASS, 'ml-auto text-muted-foreground')} onClick={onClear}>Clear</button>
      {open === 'tag' && (
        <form onSubmit={addTag} className="flex w-full flex-wrap items-center gap-2">
          <input
            autoFocus
            value={tag}
            // A comma would make two tags look like one.
            onChange={(event) => setTag(event.target.value.replaceAll(',', ''))}
            maxLength={MAX_PROJECT_TAG_LENGTH}
            list="project-tags"
            placeholder="Tag"
            aria-label="Tag to add"
            className={cn(FIELD_CLASS, 'w-[200px]')}
          />
          <datalist id="project-tags">{knownTags.map((known) => <option key={known} value={known} />)}</datalist>
          <button type="submit" disabled={!tag.trim()} className={BUTTON_CLASS}>Add</button>
        </form>
      )}
      {open === 'more' && (
        <div className="flex w-full flex-wrap items-center gap-2">
          <button type="button" className={BUTTON_CLASS} onClick={() => onChange({ kind: 'unstar' })}>Remove star</button>
          {ownTags.map((own) => (
            <button key={own} type="button" className={BUTTON_CLASS} onClick={() => onChange({ kind: 'untag', tag: own })}>
              <span className="max-w-[240px] truncate">Remove the tag {own}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
