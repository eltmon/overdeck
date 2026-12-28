/**
 * PAN-7684: the rows of the page Projects. The page scrolls as a whole, and only
 * the rows near the window are in the document. A person who is in the table
 * keeps its order.
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ProjectFreshness } from '@overdeck/contracts';

import type { ProjectState, ProjectStates } from '../../lib/projectFilter';
import { checkedLine, freshnessTooltip } from '../../lib/projectFreshness';
import type { ProjectSearchResult } from '../../lib/projectSearch';
import { useDashboardStore } from '../../lib/store';
import { useSteadyOrder } from '../../lib/useSteadyOrder';
import { cn } from '../../lib/utils';
import type { ProjectData } from '../CommandDeck/projectsData';
import { SCAN_WORDS } from '../CommandDeck/projectScan';
import { countInReview } from '../frame/ProjectPickerList';
import { ProjectMark } from '../frame/ProjectMark';
import { ProjectStarButton } from '../frame/ProjectStarButton';
import { useHostWidth } from '../frame/sidePanelFit';
import { projectOwnerOf } from '../sidebar/projectOwners';

/** Under this width of the page, the tags and the check time stand below the name. */
const WIDE = 700;
/** Rows this far outside the window are in the document too, for the next scroll and for Tab. */
const MOUNTED_BEYOND_PX = 400;
const SCROLL_STEP_PX = 100;
const WIDE_COLUMNS = 'grid-cols-[1.75rem_1.75rem_minmax(11rem,1.2fr)_minmax(9rem,1fr)_minmax(5rem,0.7fr)_minmax(10rem,1fr)]';
const NARROW_COLUMNS = 'grid-cols-[2.75rem_minmax(0,1fr)_2.75rem]';

/** What goes on in the project, the most urgent first. At most the first has a color. */
function GoingOn({ project, state }: { project: ProjectData; state: ProjectState }) {
  const inReview = useDashboardStore((store) => countInReview(store, project));
  const parts = [
    ...(state.needsMe > 0 ? [{ text: `${state.needsMe} ${state.needsMe === 1 ? 'needs' : 'need'} you`, tone: 'text-warning-foreground' }] : []),
    ...(state.mainFailing ? [{ text: 'main fails', tone: 'text-destructive-foreground' }] : []),
    ...(state.working > 0 ? [{ text: `${state.working} working`, tone: '' }] : []),
    ...(inReview > 0 ? [{ text: `${inReview} in review`, tone: '' }] : []),
    ...(state.isNew ? [{ text: 'new merges', tone: '' }] : []),
  ];
  // "Nothing" is a claim: only for an awake project whose issues were read, or in which nothing is under way (`deferred`).
  const quiet = state.asleep ? 'asleep' : project.scan && project.scan !== 'deferred' ? SCAN_WORDS[project.scan].short : 'nothing';
  return (
    <span className="block truncate text-muted-foreground">
      {parts.length === 0 ? quiet : parts.map(({ text, tone }, index) => (
        <span key={text}>{index > 0 && ' · '}<span className={index === 0 ? tone : undefined}>{text}</span></span>
      ))}
    </span>
  );
}

function Checked({ freshness, asleep, nowMs }: { freshness: ProjectFreshness | undefined; asleep: boolean; nowMs: number }) {
  const line = checkedLine(freshness, asleep, nowMs);
  return (
    <span title={freshness && freshnessTooltip(freshness)} className={cn('block truncate', line?.failed ? 'text-destructive-foreground' : 'text-muted-foreground')}>
      {line?.text ?? 'last check not known'}
    </span>
  );
}

export interface ProjectsTableProps {
  /** In the order of now, each with its `why`. */
  rows: readonly ProjectSearchResult[];
  states: ProjectStates;
  freshness: ReadonlyMap<string, ProjectFreshness>;
  nowMs: number;
  /** Another value takes the order anew. */
  filterKey: string;
  scrollerRef: RefObject<HTMLElement | null>;
  onOpen: (project: ProjectData) => void;
  /** False for a row that the person cannot change. */
  canChange: (key: string) => boolean;
  onStar: (key: string, starred: boolean) => void;
  /** Registry keys, also of rows that the filter hides. */
  selected: ReadonlySet<string>;
  onSelect: (keys: readonly string[], selected: boolean) => void;
}

function SelectBox({ label, checked, isPartly = false, onToggle }: { label: string; checked: boolean; isPartly?: boolean; onToggle: (checked: boolean, isRange: boolean) => void }) {
  return (
    <label className="flex h-7 w-7 cursor-pointer items-center justify-center [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11">
      <input
        type="checkbox"
        aria-label={label}
        checked={checked}
        ref={(box) => { if (box) box.indeterminate = isPartly; }}
        onChange={(event) => onToggle(event.target.checked, (event.nativeEvent as MouseEvent).shiftKey === true)}
        className="h-4 w-4 accent-primary"
      />
    </label>
  );
}

/**
 * The part of the scroller that shows, in steps, so that not every pixel of a
 * scroll draws the table. Not `useVirtualizer`: the React Compiler skips a
 * component that uses it, and rows of known heights need no measuring.
 */
function useScrollWindow(scrollerRef: RefObject<HTMLElement | null>): { scrollTop: number; height: number } {
  const [view, setView] = useState({ scrollTop: 0, height: 0 });
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const read = () => {
      const next = { scrollTop: Math.floor(scroller.scrollTop / SCROLL_STEP_PX) * SCROLL_STEP_PX, height: scroller.offsetHeight };
      setView((before) => (before.scrollTop === next.scrollTop && before.height === next.height ? before : next));
    };
    read();
    scroller.addEventListener('scroll', read, { passive: true });
    const resized = new ResizeObserver(read);
    resized.observe(scroller);
    return () => {
      scroller.removeEventListener('scroll', read);
      resized.disconnect();
    };
  }, [scrollerRef]);
  return view;
}

function place<Row>(rows: readonly Row[], sizeOf: (row: Row) => number): { placed: Array<Row & { index: number; start: number; size: number }>; total: number } {
  let total = 0;
  const placed = rows.map((row, index) => {
    const [start, size] = [total, sizeOf(row)];
    total += size;
    return { ...row, index, start, size };
  });
  return { placed, total };
}

export function ProjectsTable({ rows, states, freshness, nowMs, filterKey, scrollerRef, onOpen, canChange, onStar, selected, onSelect }: ProjectsTableProps) {
  const [pointerIn, setPointerIn] = useState(false);
  const [focusIn, setFocusIn] = useState(false);
  const { hostRef, hostWidth } = useHostWidth();
  const isNarrow = hostWidth > 0 && hostWidth < WIDE; // 0: not measured yet
  const ordered = useSteadyOrder(
    rows.length > 0 ? [{ id: 'owner', owner: null, projects: rows.map((row) => ({ key: row.project.key, ...row })) }] : [],
    { held: pointerIn || focusIn, resetKey: filterKey },
  ).flatMap((section) => section.projects);

  const selectable = ordered.map(({ key }) => key).filter(canChange);
  const selectedHere = selectable.filter((key) => selected.has(key)).length;
  /** Where a range starts: the row that was clicked last. */
  const lastRef = useRef<string | null>(null);
  const select = (key: string, isSelected: boolean, isRange: boolean) => {
    const [from, to] = [selectable.indexOf(lastRef.current ?? ''), selectable.indexOf(key)].sort((a, b) => a - b) as [number, number];
    onSelect(isRange && from >= 0 ? selectable.slice(from, to + 1) : [key], isSelected);
    lastRef.current = key;
  };

  const bodyRef = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  // The filters above can take one line or five.
  useLayoutEffect(() => {
    const [body, scroller] = [bodyRef.current, scrollerRef.current];
    if (!body || !scroller) return;
    const top = Math.round(body.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
    if (top !== offset) setOffset(top);
  });
  const { scrollTop, height } = useScrollWindow(scrollerRef);
  const { placed, total } = place(ordered, ({ key }) => {
    // Every row clips its lines, so its height is known without a measurement.
    if (!isNarrow) return 48;
    return (states.get(key)?.tags.length ?? 0) > 0 ? 100 : 80;
  });
  const [from, to] = [scrollTop - offset - MOUNTED_BEYOND_PX, scrollTop - offset + height + MOUNTED_BEYOND_PX];
  const mounted = placed.filter(({ start, size }) => start + size > from && start < to);

  return (
    <div
      role="table"
      aria-label="Projects"
      aria-rowcount={ordered.length + 1}
      onPointerEnter={() => setPointerIn(true)}
      onPointerLeave={() => setPointerIn(false)}
      onFocus={() => setFocusIn(true)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusIn(false); }}
      className="mt-3 rounded-md border border-border bg-card text-[13px]"
    >
      <div ref={hostRef} aria-hidden />
      <div role="row" aria-rowindex={1} className={cn('sticky top-0 z-10 grid items-center gap-3 rounded-t-md border-b border-border bg-card px-2 py-2 text-[12px] text-muted-foreground', isNarrow ? NARROW_COLUMNS : WIDE_COLUMNS)}>
        <span role="columnheader">
          {selectable.length > 0 && (
            <SelectBox
              label="Select all projects that match"
              checked={selectedHere === selectable.length}
              isPartly={selectedHere > 0 && selectedHere < selectable.length}
              onToggle={(isSelected) => onSelect(selectable, isSelected)}
            />
          )}
        </span>
        {!isNarrow && <span role="columnheader"><span className="sr-only">Star</span></span>}
        <span role="columnheader">Project</span>
        {isNarrow && <span role="columnheader"><span className="sr-only">Star</span></span>}
        {!isNarrow && ['What is going on', 'Tags', 'Checked'].map((name) => <span key={name} role="columnheader">{name}</span>)}
      </div>
      <div ref={bodyRef} role="rowgroup" className="relative" style={{ height: total }}>
        {mounted.map(({ project, why, index, start, size }) => {
          const state = states.get(project.key);
          if (!state) return null;
          const owner = projectOwnerOf(project);
          const star = canChange(project.key) && (
            <ProjectStarButton name={project.name} starred={state.starred} onToggle={() => onStar(project.key, !state.starred)} testId={`projects-star-${project.key}`} />
          );
          const goingOn = <GoingOn project={project} state={state} />;
          const checked = <Checked freshness={freshness.get(project.key)} asleep={state.asleep} nowMs={nowMs} />;
          const tags = <span className="block truncate text-muted-foreground" title={state.tags.join(', ')}>{state.tags.join(', ')}</span>;
          return (
            <div
              key={project.key}
              role="row"
              aria-rowindex={index + 2}
              data-testid={`projects-row-${project.key}`}
              className={cn('list-row absolute inset-x-0 top-0 grid items-center gap-3 border-b border-border px-2', isNarrow ? NARROW_COLUMNS : WIDE_COLUMNS)}
              style={{ height: size, transform: `translateY(${start}px)` }}
            >
              <span role="cell">
                {canChange(project.key) && (
                  <SelectBox label={`Select ${project.name}`} checked={selected.has(project.key)} onToggle={(isSelected, isRange) => select(project.key, isSelected, isRange)} />
                )}
              </span>
              {!isNarrow && <span role="cell">{star}</span>}
              <span role="cell" className="min-w-0">
                <button type="button" onClick={() => onOpen(project)} title={project.path} className="flex w-full min-w-0 items-center gap-2 rounded-md py-1 text-left">
                  <ProjectMark size="sm" name={project.name} projectKey={project.key} />
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-baseline gap-2">
                      <span className="truncate font-medium text-foreground">{project.name}</span>
                      {owner && <span className="max-w-[45%] shrink-0 truncate text-[12px] text-muted-foreground">{owner}</span>}
                    </span>
                    {why && !isNarrow && <span className="block truncate text-[11px] text-muted-foreground">{why}</span>}
                  </span>
                </button>
                {isNarrow && <span className="block text-[12px]">{goingOn}{checked}{state.tags.length > 0 && tags}</span>}
              </span>
              {isNarrow && <span role="cell">{star}</span>}
              {!isNarrow && (
                <>
                  <span role="cell" className="min-w-0">{goingOn}</span>
                  <span role="cell" className="min-w-0">{tags}</span>
                  <span role="cell" className="min-w-0">{checked}</span>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
