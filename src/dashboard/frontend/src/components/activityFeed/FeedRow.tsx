/**
 * The shell every Activity feed row shares (PAN-6732): ID, title, one badge, time and a chevron on
 * the title line, one sentence below, then the row's actions. A row with `onOpen` goes to its
 * destination, and with children too its chevron is a button that expands them (PAN-8027). A row
 * with only children expands in place.
 *
 * Narrow first: the wide layout starts when the feed's own container reaches 560 px (FR-15), so the
 * right-column drawer stays narrow on a wide screen.
 */
import { useId, useState, type ComponentProps, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { FEED_STAGE_META, type FeedSignal, type FeedStage } from '@overdeck/contracts';
import { cn } from '../../lib/utils';
import { IssuePeek } from '../issue-detail/IssuePeek';
import { IssueAnchor } from '../issue-link/IssueAnchor';
import { feedTime, timelineTime } from './feedText';

const BADGE_CLASS: Record<FeedSignal, string> = {
  human: 'badge-bg-warning badge-border-warning text-warning-foreground',
  machine: 'badge-bg-info badge-border-info text-info-foreground',
  specialist: 'badge-bg-signal-review badge-border-signal-review text-signal-review-foreground',
  outcome: 'badge-bg-success badge-border-success text-success-foreground',
  broken: 'badge-bg-destructive badge-border-destructive text-destructive-foreground',
  neutral: 'badge-border-muted text-muted-foreground',
};

export function FeedBadge({ label, signal }: { label: string; signal: FeedSignal }) {
  return (
    <span
      data-testid="feed-badge"
      className={cn('inline-flex h-5 items-center whitespace-nowrap rounded-md border px-[7px] text-[11px] font-medium', BADGE_CLASS[signal])}
    >
      {label}
    </span>
  );
}

export function StageBadge({ stage }: { stage: FeedStage }) {
  return <FeedBadge {...FEED_STAGE_META[stage]} />;
}

export function FeedButton({ primary = false, className, ...props }: ComponentProps<'button'> & { primary?: boolean }) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        'h-[26px] rounded-md border px-2.5 text-[12px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60',
        primary
          ? 'badge-bg-warning badge-border-warning text-warning-foreground hover:border-warning'
          : 'border-border bg-accent text-foreground hover:border-muted-foreground',
        className,
      )}
    />
  );
}

export interface FeedRowProps {
  /** The issue ID, in mono before the title. */
  id?: string | null;
  icon?: ReactNode;
  title: string;
  badge?: ReactNode;
  at: string;
  now: Date;
  summary?: ReactNode;
  note?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  onOpen?: () => void;
  /** False when `onOpen` leads elsewhere than to the issue `id`: then the row is no link to it. */
  opensIssue?: boolean;
  testId?: string;
}

export function FeedRow({ id, icon, title, badge, at, now, summary, note, actions, children, onOpen, opensIssue = true, testId }: FeedRowProps) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const toggle = { 'aria-expanded': open, 'aria-controls': open ? detailId : undefined, onClick: () => setOpen((value) => !value) };
  const split = onOpen !== undefined && Boolean(children);
  const chevron = (
    <ChevronRight
      aria-hidden="true"
      className={cn('h-3.5 w-3.5 shrink-0 text-faint-foreground transition-transform duration-150 motion-reduce:transition-none', open && 'rotate-90')}
    />
  );
  const mainClass = 'grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 p-2.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @[560px]:px-3';
  const content = (
    <>
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 @[560px]:flex-nowrap @[560px]:gap-x-2">
        {icon}
        {id && <span className="shrink-0 font-mono-ui text-[12px] text-muted-foreground">{id}</span>}
        <span
          data-testid="feed-row-title"
          title={title}
          className="line-clamp-2 min-w-0 text-[13px] font-medium text-foreground [overflow-wrap:anywhere] @[560px]:block @[560px]:truncate"
        >
          {title}
        </span>
      </span>
      <span className="flex items-center gap-2.5 self-start @[560px]:row-span-2">
        {badge}
        {at && (
          <time
            dateTime={at}
            title={new Date(at).toLocaleString()}
            className="text-right font-mono-ui text-[11px] tabular-nums text-muted-foreground @[560px]:min-w-14"
          >
            {feedTime(at, now)}
          </time>
        )}
        {!split && chevron}
      </span>
      {(summary || note) && (
        <span className="col-span-2 flex min-w-0 flex-col gap-0.5 text-[12px] text-muted-foreground [overflow-wrap:anywhere] @[560px]:col-span-1">
          {summary && <span className="text-body-foreground">{summary}</span>}
          {note}
        </span>
      )}
    </>
  );
  const main = id && onOpen && opensIssue
    ? <IssueAnchor issueId={id} onOpen={onOpen} className={mainClass}>{content}</IssueAnchor>
    : <button type="button" {...(onOpen ? { onClick: onOpen } : toggle)} className={mainClass}>{content}</button>;
  return (
    <div data-testid={testId ?? 'feed-row'}>
      <div className="flex">
        {id && onOpen ? <IssuePeek issueId={id}>{main}</IssuePeek> : main}
        {split && (
          <button
            type="button"
            {...toggle}
            aria-label={`Show details of ${id ?? title}`}
            className="flex shrink-0 items-start pr-2.5 pt-3 transition-colors @[560px]:-ml-0.5 @[560px]:pr-3 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {chevron}
          </button>
        )}
      </div>
      {actions && <div className="flex flex-wrap gap-2 px-2.5 pb-2.5 pt-0.5 @[560px]:px-3">{actions}</div>}
      {open && children && (
        <div id={detailId} data-testid="feed-row-detail" className="px-2.5 pb-3 pt-1.5 text-[12px] @[560px]:px-3">
          {children}
        </div>
      )}
    </div>
  );
}

/** A dated line of an expanded row. `issueId` makes its text a link to that issue, `onClick` a button. */
export function TimelineLine({ at, now, quiet = false, issueId, onClick, children }: { at: string; now: Date; quiet?: boolean; issueId?: string; onClick?: () => void; children: ReactNode }) {
  const clickable = 'underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
  const text = cn('min-w-0 text-left [overflow-wrap:anywhere]', quiet ? 'text-muted-foreground' : 'text-body-foreground');
  return (
    <li className="grid grid-cols-[56px_10px_minmax(0,1fr)] items-baseline gap-2 py-0.5 @[560px]:grid-cols-[64px_12px_minmax(0,1fr)]" data-quiet={quiet || undefined}>
      <time dateTime={at} title={new Date(at).toLocaleString()} className="text-right font-mono-ui text-[11px] text-muted-foreground">
        {timelineTime(at, now)}
      </time>
      <span aria-hidden="true" className="h-1.5 w-1.5 -translate-y-px rounded-full bg-state-waiting" />
      {issueId
        ? <IssueAnchor issueId={issueId} className={cn(text, clickable)}>{children}</IssueAnchor>
        : onClick
          ? <button type="button" onClick={onClick} className={cn(text, clickable)}>{children}</button>
          : <span className={text}>{children}</span>}
    </li>
  );
}

export function TimelineList({ children }: { children: ReactNode }) {
  return <ul className="border-t border-dashed border-border pt-2">{children}</ul>;
}

export function FeedLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="text-[12px] text-primary-ink underline-offset-[3px] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {children}
    </button>
  );
}
