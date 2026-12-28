/** PAN-7684: the field, the filters with their counts, the tags and the saved filters of the page Projects. */
import { useState, type FormEvent } from 'react';
import { MAX_FILTER_NAME_LENGTH, PROJECT_FILTER_CONDITIONS, type ProjectFilter, type ProjectFilterCondition, type SavedProjectFilter } from '@overdeck/contracts';
import { X } from 'lucide-react';

import { countCondition, filterProjects, isSameFilter, NO_FILTER, type ProjectStates } from '../../lib/projectFilter';
import type { FilterChange } from '../../lib/projectPersonal';
import { cn } from '../../lib/utils';
import type { ProjectData } from '../CommandDeck/projectsData';

const CONDITION_WORDS: Record<ProjectFilterCondition, string> = {
  'needs-me': 'Needs me',
  working: 'Working',
  'main-failing': 'Main failing',
  new: 'New since last visit',
  starred: 'Starred',
  asleep: 'Asleep',
};
/** More tags than this wait behind a button. */
const TAGS_SHOWN = 12;

export const FIELD_CLASS = 'h-8 min-w-0 rounded-md border border-input bg-background px-2.5 text-[13px] text-foreground placeholder:text-muted-foreground [@media(pointer:coarse)]:h-11';
export const BUTTON_CLASS = 'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-[12px] text-foreground hover:bg-accent disabled:text-muted-foreground [@media(pointer:coarse)]:h-11';

function FilterButton({ label, count, active, onClick }: { label: string; count: number; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(BUTTON_CLASS, active ? 'bg-muted' : 'text-muted-foreground')}
    >
      <span className="max-w-[240px] truncate">{label}</span>
      <span className="font-mono-ui text-[11px] text-muted-foreground">{count}</span>
    </button>
  );
}

function SaveFilter({ onSave }: { onSave: (name: string) => void }) {
  const [name, setName] = useState<string | null>(null);
  if (name === null) return <button type="button" className={BUTTON_CLASS} onClick={() => setName('')}>Save this filter</button>;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    onSave(name.trim());
    setName(null);
  };
  return (
    <form onSubmit={submit} onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setName(null); } }} className="flex min-w-0 items-center gap-2">
      <input autoFocus value={name} maxLength={MAX_FILTER_NAME_LENGTH} onChange={(event) => setName(event.target.value)} aria-label="Name of the filter" placeholder="Name" className={cn(FIELD_CLASS, 'w-[160px]')} />
      <button type="submit" disabled={!name.trim()} className={BUTTON_CLASS}>Save</button>
      <button type="button" className={BUTTON_CLASS} onClick={() => setName(null)}>Cancel</button>
    </form>
  );
}

export interface ProjectFiltersProps {
  projects: readonly ProjectData[];
  states: ProjectStates;
  filter: ProjectFilter;
  saved: readonly SavedProjectFilter[];
  onChange: (filter: ProjectFilter) => void;
  onChangeSaved: (change: FilterChange) => void;
}

export function ProjectFilters({ projects, states, filter, saved, onChange, onChangeSaved }: ProjectFiltersProps) {
  const [allTags, setAllTags] = useState(false);
  const tagCounts = new Map<string, number>();
  for (const { tags } of states.values()) for (const tag of tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  const isPicked = (tag: string) => filter.tags.some((picked) => picked.toLowerCase() === tag.toLowerCase());
  // A tag of the address or of a saved filter that no project has any more must stay in sight, or nobody could take it out.
  for (const tag of filter.tags) if (![...tagCounts.keys()].some((known) => known.toLowerCase() === tag.toLowerCase())) tagCounts.set(tag, 0);
  const tags = [...tagCounts].sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b));
  const shownTags = tags.filter(([tag], index) => allTags || index < TAGS_SHOWN || isPicked(tag));
  const toggleTag = (tag: string) => onChange({
    ...filter,
    tags: isPicked(tag) ? filter.tags.filter((picked) => picked.toLowerCase() !== tag.toLowerCase()) : [...filter.tags, tag],
  });

  return (
    <div className="mt-4 flex flex-col gap-2">
      <input
        type="search"
        value={filter.text}
        onChange={(event) => onChange({ ...filter, text: event.target.value })}
        placeholder="Name, tag, issue number or a link"
        aria-label="Filter projects"
        data-testid="projects-filter"
        className={cn(FIELD_CLASS, 'w-full max-w-[420px]')}
      />
      <div role="group" aria-label="Filters" className="flex flex-wrap items-center gap-2">
        <FilterButton label="All" count={projects.length} active={filter.condition === null} onClick={() => onChange({ ...filter, condition: null })} />
        {PROJECT_FILTER_CONDITIONS.map((condition) => (
          <FilterButton
            key={condition}
            label={CONDITION_WORDS[condition]}
            count={countCondition(states, condition)}
            active={filter.condition === condition}
            onClick={() => onChange({ ...filter, condition: filter.condition === condition ? null : condition })}
          />
        ))}
      </div>
      {tags.length > 0 && (
        <div role="group" aria-label="Tags" className="flex flex-wrap items-center gap-2">
          <span className="text-[12px] text-muted-foreground">Tags</span>
          {shownTags.map(([tag, count]) => <FilterButton key={tag} label={tag} count={count} active={isPicked(tag)} onClick={() => toggleTag(tag)} />)}
          {shownTags.length < tags.length && (
            <button type="button" className={cn(BUTTON_CLASS, 'text-muted-foreground')} onClick={() => setAllTags(true)}>{tags.length - shownTags.length} more tags</button>
          )}
        </div>
      )}
      {(saved.length > 0 || !isSameFilter(filter, NO_FILTER)) && (
        <div role="group" aria-label="Saved filters" className="flex flex-wrap items-center gap-2">
          {saved.length > 0 && <span className="text-[12px] text-muted-foreground">Saved</span>}
          {saved.map((one) => (
            <span key={one.id} className="inline-flex items-center">
              <FilterButton
                label={one.name}
                count={filterProjects(projects, states, one).length}
                active={isSameFilter(one, filter)}
                onClick={() => onChange({ condition: one.condition, tags: one.tags, text: one.text })}
              />
              <button
                type="button"
                aria-label={`Remove the saved filter ${one.name}`}
                title={`Remove the saved filter ${one.name}`}
                onClick={() => onChangeSaved({ remove: one.id })}
                className="flex h-8 w-7 items-center justify-center rounded-md text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
              >
                <X aria-hidden size={14} />
              </button>
            </span>
          ))}
          {!isSameFilter(filter, NO_FILTER) && !saved.some((one) => isSameFilter(one, filter)) && (
            <SaveFilter onSave={(name) => onChangeSaved({ save: { ...filter, text: filter.text.trim(), name } })} />
          )}
        </div>
      )}
    </div>
  );
}
