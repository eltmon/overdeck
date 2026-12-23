import { ArrowUpDown } from 'lucide-react';
import { BACKLOG_SORT_KEY_LABELS, BACKLOG_SORT_PRESETS, sortPresetOf, type BacklogSort, type BacklogSortPreset } from './backlogTableSort';

export interface BacklogSortControlProps {
  sort: BacklogSort;
  onChange: (next: BacklogSort) => void;
  /** True while the project the sort is stored for is unknown (PAN-7002). */
  disabled?: boolean;
}

/** PAN-6981: the visible Sort menu next to Filters, in the List view only. */
export function BacklogSortControl({ sort, onChange, disabled }: BacklogSortControlProps) {
  const preset = sortPresetOf(sort);

  return (
    <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <ArrowUpDown className="w-3 h-3" aria-hidden />
      Sort
      <select
        data-testid="backlog-sort-select"
        value={preset ?? 'custom'}
        disabled={disabled}
        onChange={(e) => {
          const found = BACKLOG_SORT_PRESETS.find((p) => p.id === e.target.value);
          if (found) onChange(found.sort);
        }}
        className="h-7 rounded-md border border-border bg-card px-2 text-xs text-foreground focus:outline-none focus:border-primary disabled:opacity-50"
      >
        {preset === null && (
          <option value="custom" disabled>
            {`Column: ${BACKLOG_SORT_KEY_LABELS[sort.key]} ${sort.direction === 'asc' ? '↑' : '↓'}`}
          </option>
        )}
        {BACKLOG_SORT_PRESETS.map((p: { id: BacklogSortPreset; label: string }) => (
          <option key={p.id} value={p.id}>{p.label}</option>
        ))}
      </select>
    </label>
  );
}
