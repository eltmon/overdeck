/**
 * PAN-6033 — one Home row: a 6 px state dot (or a lead icon), a kind line
 * (state word plus issue id), the title as a link or a button that opens the subject,
 * optional body, then at most one button (PAN-8034). Below 640 px of page width
 * the button wraps under the text. `below` is a block under the row, from the
 * title to the right edge. With `facts`, the agent and the cost stand in one
 * line in all sections from 760 px, and under the title below that. One colored
 * signal per row.
 */
import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '../../../lib/utils';
import { IssuePeek } from '../../issue-detail/IssuePeek';
import { IssueNameLink } from '../../issue-link/IssueOpener';
import type { HomeRowFacts } from '../useHomeRowFacts';
import { RowTitle } from './RowTitle';
import { SELECTED_ROW } from './selectedRow';

export type RowTone = 'needs-you' | 'live' | 'stuck' | 'waiting' | 'done' | 'none';

const DOT: Record<Exclude<RowTone, 'none'>, string> = {
  'needs-you': 'bg-state-needs-you',
  live: 'bg-state-live animate-pulse',
  stuck: 'bg-state-stuck',
  waiting: 'bg-state-waiting',
  done: 'bg-state-done',
};

export function RowDot({ tone }: { tone: RowTone }) {
  if (tone === 'none') return null;
  return <span aria-hidden data-tone={tone} className={cn('inline-block h-1.5 w-1.5 shrink-0 rounded-full', DOT[tone])} />;
}

/** The kind line: a state word, then an issue id in the UI mono face. */
export function RowKind({ word, wordTone, id, extra }: { word?: ReactNode; wordTone?: 'needs-you' | 'stuck' | 'live'; id?: string; extra?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
      {word && (
        <span
          className={cn(
            wordTone === 'needs-you' && 'font-medium text-state-needs-you',
            wordTone === 'stuck' && 'font-medium text-state-stuck',
            wordTone === 'live' && 'text-state-live',
          )}
        >
          {word}
        </span>
      )}
      {id && <IssueNameLink issueId={id} className="font-mono-ui text-[11px]" />}
      {extra}
    </div>
  );
}

/** A muted 12 px line under a row title (ID, progress, age). */
export function RowMeta({ children }: { children: ReactNode }) {
  return <div className="mt-0.5 break-words text-xs text-muted-foreground">{children}</div>;
}

export interface HomeRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  /** Names the row on the page, so that keys can select it (PAN-8037). */
  rowKey?: string;
  tone?: RowTone;
  /** Replaces the dot (for example a done check). */
  lead?: ReactNode;
  kind?: ReactNode;
  title: ReactNode;
  onOpen?: () => void;
  /** The hover card of this issue shows on the row's text, not on what a person answers or presses. */
  peekIssueId?: string;
  /** The issue that a click on the title opens; null when it opens something else. Default `peekIssueId`. */
  linkIssueId?: string | null;
  body?: ReactNode;
  actions?: ReactNode;
  /** Under the row, from the column of the title to the right edge: an answer field. */
  below?: ReactNode;
  /** The agent and the cost, while "Show agents and cost" is on. */
  facts?: HomeRowFacts;
  compact?: boolean;
}

export function HomeRow({ rowKey, tone = 'none', lead, kind, title, onOpen, peekIssueId, linkIssueId = peekIssueId, body, actions, below, facts, compact = false, children, className, ...rest }: HomeRowProps) {
  const text = (
    <>
      {kind}
      <RowTitle issueId={linkIssueId} onOpen={onOpen} className="break-words text-sm font-medium leading-snug text-foreground">{title}</RowTitle>
      {body && <div className="mt-1 max-w-[64ch] break-words text-[13px] text-body-foreground">{body}</div>}
    </>
  );
  return (
    <div
      data-key-row={rowKey}
      className={cn(
        SELECTED_ROW,
        'list-row grid grid-cols-[14px_minmax(0,1fr)] gap-x-3 px-4 @[640px]/home:grid-cols-[14px_minmax(0,1fr)_auto]',
        facts && '@[760px]/home:grid-cols-[14px_minmax(150px,1fr)_168px_64px_176px]',
        compact ? 'items-center py-2.5' : 'items-start py-3.5',
        className,
      )}
      {...rest}
    >
      <div className={cn('flex justify-center', !compact && 'pt-[7px]')}>{lead ?? <RowDot tone={tone} />}</div>
      <div data-testid="home-row-title" className="min-w-0">
        {peekIssueId ? <IssuePeek issueId={peekIssueId} className="block">{text}</IssuePeek> : text}
        {children}
      </div>
      {facts && (
        <div className="col-start-2 mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground @[760px]/home:contents">
          <span data-testid="home-row-agent" className={cn('min-w-0 break-words @[760px]/home:col-start-3 @[760px]/home:row-start-1', !compact && '@[760px]/home:pt-1.5')}>
            <span className="sr-only">Agent </span>{facts.agent}
          </span>
          <span data-testid="home-row-cost" className={cn('tabular-nums @[760px]/home:col-start-4 @[760px]/home:row-start-1 @[760px]/home:text-right', !compact && '@[760px]/home:pt-1.5')}>
            <span className="sr-only">Cost </span>{facts.cost}
          </span>
        </div>
      )}
      {actions && (
        <div
          className={cn(
            'col-start-2 mt-2 flex flex-wrap items-center gap-1.5 @[640px]/home:col-start-3 @[640px]/home:row-start-1 @[640px]/home:mt-0 @[640px]/home:justify-end @[640px]/home:pt-0.5',
            facts && '@[760px]/home:col-start-5',
          )}
        >
          {actions}
        </div>
      )}
      {below && <div className="col-[2/-1] mt-2 min-w-0">{below}</div>}
    </div>
  );
}
