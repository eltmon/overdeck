/**
 * PAN-6033 — one Home row: a 6 px state dot (or a lead icon), a kind line
 * (state word plus issue id), the title as a button that opens the subject,
 * optional body, then at most one primary action plus a quiet Open. Below
 * 640 px of page width the actions wrap under the text. One colored signal per row.
 */
import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '../../../lib/utils';
import { IssuePeek } from '../../issue-detail/IssuePeek';
import { IssueNameLink } from '../../issue-link/IssueOpener';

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
  tone?: RowTone;
  /** Replaces the dot (for example a done check). */
  lead?: ReactNode;
  kind?: ReactNode;
  title: ReactNode;
  onOpen?: () => void;
  /** The hover card of this issue shows on the row's text, not on what a person answers or presses. */
  peekIssueId?: string;
  body?: ReactNode;
  actions?: ReactNode;
  compact?: boolean;
}

export function HomeRow({ tone = 'none', lead, kind, title, onOpen, peekIssueId, body, actions, compact = false, children, className, ...rest }: HomeRowProps) {
  const text = (
    <>
      {kind}
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          className="block max-w-full break-words text-left text-sm font-medium leading-snug text-foreground hover:underline hover:underline-offset-[3px]"
        >
          {title}
        </button>
      ) : (
        <div className="break-words text-sm font-medium leading-snug text-foreground">{title}</div>
      )}
      {body && <div className="mt-1 max-w-[64ch] break-words text-[13px] text-body-foreground">{body}</div>}
    </>
  );
  return (
    <div
      className={cn(
        'list-row grid grid-cols-[14px_minmax(0,1fr)] gap-x-3 px-4 @[640px]/home:grid-cols-[14px_minmax(0,1fr)_auto]',
        compact ? 'items-center py-2.5' : 'items-start py-3.5',
        className,
      )}
      {...rest}
    >
      <div className={cn('flex justify-center', !compact && 'pt-[7px]')}>{lead ?? <RowDot tone={tone} />}</div>
      <div className="min-w-0">
        {peekIssueId ? <IssuePeek issueId={peekIssueId} className="block">{text}</IssuePeek> : text}
        {children}
      </div>
      {actions && (
        <div className="col-start-2 mt-2 flex flex-wrap items-center gap-1.5 @[640px]/home:col-start-3 @[640px]/home:mt-0 @[640px]/home:justify-end @[640px]/home:pt-0.5">
          {actions}
        </div>
      )}
    </div>
  );
}
