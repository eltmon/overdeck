/**
 * One issue in an order-book lane (PAN-5597 WI-6): position, id, the full
 * title, one status tag, and only the notes that apply. Row actions show on
 * hover and on keyboard focus. Where a finger can touch, no action lies on the
 * title and one button opens a menu with the same actions (PAN-8038). The ID
 * and the title are links to the issue (PAN-6954, PAN-8072).
 */
import { useRef, useState, type DragEvent } from 'react';
import type { OrderBookItem } from '@overdeck/contracts';
import { ArrowDown, ArrowUp, GripVertical, MoreHorizontal } from 'lucide-react';

import { IssuePeek } from '../issue-detail/IssuePeek';
import { IssueAnchor } from '../issue-link/IssueAnchor';
import { MenuItemButton, MenuOverlay, MenuSurface } from '../shared/ContextMenu';
import type { ItemStatus, ItemStatusTone } from './itemStatus';

export const STATUS_TAG_CLASSES: Record<ItemStatusTone, string> = {
  success: 'border-success/[0.32] bg-success/[0.08] text-success-foreground',
  warning: 'border-warning/[0.32] bg-warning/[0.08] text-warning-foreground',
  info: 'border-info/[0.32] bg-info/[0.08] text-info-foreground',
  neutral: 'border-border text-muted-foreground',
};

const LEFT_BORDER: Partial<Record<ItemStatus['kind'], string>> = {
  working: 'border-l-info',
  review: 'border-l-warning',
  landed: 'border-l-success',
};

export interface IssueRequirements {
  prereqs: string[];
  reVerify: boolean;
  planAtPickup: boolean;
}

interface IssueRowProps {
  item: OrderBookItem;
  title?: string;
  status: ItemStatus;
  /** Muted notes under the title, already filtered to what applies. */
  notes: string[];
  readOnly?: boolean;
  onDragStart?: (issueId: string) => void;
  onDrop?: (event: DragEvent, lane: OrderBookItem['lane'], order: number) => void;
  /** One place up or down among the rows that show; left out at an end. */
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onSwapLane?: (item: OrderBookItem) => void;
  onRemove?: (issueId: string) => void;
  onSaveOptions?: (issueId: string, requirements: IssueRequirements) => Promise<void>;
  /** Opens the issue drawer for this row's issue. */
  onOpenIssue: (issueId: string) => void;
}

function parseIds(value: string): string[] {
  return [...new Set(value.split(/[\s,]+/).map((entry) => entry.trim().toUpperCase()).filter(Boolean))];
}

export function IssueRow({
  item,
  title,
  status,
  notes,
  readOnly = false,
  onDragStart,
  onDrop,
  onMoveUp,
  onMoveDown,
  onSwapLane,
  onRemove,
  onSaveOptions,
  onOpenIssue,
}: IssueRowProps) {
  const [editing, setEditing] = useState(false);
  const [prereqs, setPrereqs] = useState('');
  const [reVerify, setReVerify] = useState(false);
  const [planAtPickup, setPlanAtPickup] = useState(false);
  const [saving, setSaving] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const landed = status.kind === 'landed';
  const open = () => onOpenIssue(item.issue);

  const openOptions = () => {
    setPrereqs(item.prereqs.join(', '));
    setReVerify(item.reVerify);
    setPlanAtPickup(item.planAtPickup ?? false);
    setEditing(true);
  };

  const save = async () => {
    if (!onSaveOptions) return;
    setSaving(true);
    try {
      await onSaveOptions(item.issue, { prereqs: parseIds(prereqs), reVerify, planAtPickup });
      setEditing(false);
    } catch {
      // The list reports the error; keep the block open so the operator can correct it.
    }
    setSaving(false);
  };

  const laneAction = item.lane === 'A' ? 'Run one at a time' : 'Run in parallel';
  const toggleOptions = () => (editing ? setEditing(false) : openOptions());
  const hasActions = !readOnly && !landed;
  /** Closes the menu of the touch button before the action it names. */
  const pick = (action: () => void) => () => {
    setMenuOpen(false);
    action();
  };

  const draggable = !readOnly && !editing;
  return (
    <div
      data-issue={item.issue}
      data-status={status.kind}
      draggable={draggable}
      onDragStart={draggable ? () => onDragStart?.(item.issue) : undefined}
      onDragOver={readOnly ? undefined : (event) => event.preventDefault()}
      onDrop={readOnly ? undefined : (event) => onDrop?.(event, item.lane, item.order)}
      className={`list-row group border-l-2 border-t border-t-border first:border-t-0 ${LEFT_BORDER[status.kind] ?? 'border-l-transparent'}`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 px-3 py-2 text-xs @[640px]/book-issues:flex-nowrap">
        {!readOnly && <GripVertical className="hidden h-3.5 w-3.5 shrink-0 cursor-grab text-faint-foreground @[640px]/book-issues:block" aria-hidden="true" />}
        <span className="hidden w-7 shrink-0 font-mono text-[11px] text-faint-foreground @[640px]/book-issues:inline">{item.lane}{item.order}</span>
        <IssuePeek issueId={item.issue}>
          <IssueAnchor issueId={item.issue} onOpen={open} className="w-[4.75rem] shrink-0 font-mono text-[11px] text-foreground hover:text-primary hover:underline" />
        </IssuePeek>
        <IssuePeek issueId={item.issue} className="order-1 min-w-0 basis-full @[640px]/book-issues:order-none @[640px]/book-issues:flex-1">
          <IssueAnchor issueId={item.issue} onOpen={open} className={`block w-fit max-w-full truncate hover:underline ${landed ? 'text-muted-foreground' : 'text-foreground'}`} title={title ?? item.issue}>{title ?? item.issue}</IssueAnchor>
          {!landed && notes.length > 0 && <div className="truncate text-[11px] text-muted-foreground">{notes.join(' · ')}</div>}
        </IssuePeek>
        {/* PAN-7060: the actions hang from the status tag and are drawn over the title, so they
            take no room and never cover the tag: left of it on a one-line row, under it on a
            two-line row. */}
        <div className="relative ml-auto flex max-w-[60%] shrink-0 @[640px]/book-issues:max-w-[210px] @[760px]/book-issues:max-w-[45%]">
          {hasActions && (
            <div className="[@media(any-pointer:coarse)]:hidden pointer-events-none absolute right-0 top-full z-[1] flex items-center gap-1 whitespace-nowrap bg-card py-0.5 pl-2 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 @[640px]/book-issues:right-full @[640px]/book-issues:top-1/2 @[640px]/book-issues:-translate-y-1/2 @[640px]/book-issues:pr-2">
              {([['up', 'Move up', onMoveUp, ArrowUp], ['down', 'Move down', onMoveDown, ArrowDown]] as const).map(([by, name, move, Icon]) => (
                // Not `disabled` at an end: that would throw away the focus of the last move.
                <button
                  key={by}
                  type="button"
                  data-move={by}
                  onClick={move}
                  aria-disabled={move === undefined}
                  title={name}
                  className="rounded-md border border-border p-1 text-muted-foreground hover:text-foreground aria-disabled:cursor-default aria-disabled:opacity-40"
                  aria-label={`${name}: ${item.issue}`}
                >
                  <Icon className="h-3 w-3" aria-hidden="true" />
                </button>
              ))}
              <button
                type="button"
                onClick={() => onSwapLane?.(item)}
                className="rounded-md border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                aria-label={`${laneAction}: ${item.issue}`}
              >
                {laneAction}
              </button>
              <button
                type="button"
                onClick={toggleOptions}
                aria-expanded={editing}
                className="rounded-md border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                aria-label={`Options: ${item.issue}`}
              >
                Options
              </button>
              <button
                type="button"
                onClick={() => onRemove?.(item.issue)}
                className="rounded-md border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-destructive"
                aria-label={`Remove: ${item.issue}`}
              >
                Remove
              </button>
            </div>
          )}
          <span title={status.label} className={`min-w-0 truncate whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11px] ${STATUS_TAG_CLASSES[status.tone]}`}>{status.label}</span>
        </div>
        {/* PAN-8038: a tap sends the hover first, so the click of the same tap would hit a button drawn over the title. */}
        {hasActions && (
          <>
            <button
              ref={menuButton}
              type="button"
              aria-label={`More: ${item.issue}`}
              data-more=""
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((shown) => !shown)}
              className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground hover:text-foreground [@media(any-pointer:coarse)]:flex"
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            </button>
            {menuOpen && (
              <>
                <MenuOverlay onClick={() => setMenuOpen(false)} />
                <MenuSurface
                  aria-label={`Actions for ${item.issue}`}
                  onClose={() => setMenuOpen(false)}
                  returnFocusRef={menuButton}
                  anchorRef={menuButton}
                  anchorSide="bottom-end"
                  className="fixed z-[1000] w-[220px]"
                >
                  {onMoveUp && <MenuItemButton onClick={pick(onMoveUp)}>Move up</MenuItemButton>}
                  {onMoveDown && <MenuItemButton onClick={pick(onMoveDown)}>Move down</MenuItemButton>}
                  <MenuItemButton onClick={pick(() => onSwapLane?.(item))}>{laneAction}</MenuItemButton>
                  <MenuItemButton onClick={pick(toggleOptions)}>Options</MenuItemButton>
                  <MenuItemButton destructive onClick={pick(() => onRemove?.(item.issue))}>Remove</MenuItemButton>
                </MenuSurface>
              </>
            )}
          </>
        )}
      </div>
      {editing && (
        <div className="list-meta grid gap-2.5 border-t border-border px-3 py-3 text-[11px]" aria-label={`Options for ${item.issue}`}>
          <label className="grid max-w-md gap-1 text-muted-foreground">
            Start only after these issues land
            <input
              value={prereqs}
              onChange={(event) => setPrereqs(event.target.value)}
              placeholder="PAN-100, PAN-101"
              className="rounded-md border border-input bg-background px-2 py-1.5 font-mono text-foreground"
            />
            <span className="text-faint-foreground">Pick from this book or type any issue ID.</span>
          </label>
          <label className="flex items-center gap-1.5 text-muted-foreground">
            <input type="checkbox" checked={reVerify} onChange={(event) => setReVerify(event.target.checked)} />
            Re-check the PRD against main before starting
          </label>
          <label className="flex items-center gap-1.5 text-muted-foreground">
            <input type="checkbox" checked={planAtPickup} onChange={(event) => setPlanAtPickup(event.target.checked)} />
            Write the plan when it starts
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => void save()}
              className="rounded-md border border-primary bg-primary px-2.5 py-1 text-primary-foreground disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button type="button" onClick={() => setEditing(false)} className="rounded-md border border-border px-2.5 py-1 text-muted-foreground hover:text-foreground">
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
