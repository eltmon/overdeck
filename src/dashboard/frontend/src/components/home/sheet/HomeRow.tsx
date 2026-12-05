/**
 * PAN-6033 — one Home row: a 6 px state dot (or a lead icon), a kind line
 * (state word plus issue id), the title as a button that opens the subject,
 * optional body, then at most one primary action plus a quiet Open. Below
 * 640 px the actions wrap under the text. One colored signal per row.
 */
import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '../../../lib/utils';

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
            wordTone === 'needs-you' && 'font-medium text-state-needs-you-foreground',
            wordTone === 'stuck' && 'font-medium text-state-stuck-foreground',
            wordTone === 'live' && 'text-state-live-foreground',
          )}
        >
          {word}
        </span>
      )}
      {id && <span className="font-mono-ui text-[11px]">{id}</span>}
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
  body?: ReactNode;
  actions?: ReactNode;
  compact?: boolean;
}

export function HomeRow({ tone = 'none', lead, kind, title, onOpen, body, actions, compact = false, children, className, ...rest }: HomeRowProps) {
  return (
    <div
      className={cn(
        'list-row grid grid-cols-[14px_minmax(0,1fr)] gap-x-3 px-4 sm:grid-cols-[14px_minmax(0,1fr)_auto]',
        compact ? 'items-center py-2.5' : 'items-start py-3.5',
        className,
      )}
      {...rest}
    >
      <div className={cn('flex justify-center', !compact && 'pt-[7px]')}>{lead ?? <RowDot tone={tone} />}</div>
      <div className="min-w-0">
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
        {children}
      </div>
      {actions && (
        <div className="col-start-2 mt-2 flex flex-wrap items-center gap-1.5 sm:col-start-3 sm:mt-0 sm:justify-end sm:pt-0.5">
          {actions}
        </div>
      )}
    </div>
  );
}
