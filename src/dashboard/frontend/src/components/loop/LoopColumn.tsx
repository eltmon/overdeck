/**
 * PAN-6143 (WI-5) — the Loop page's presentational pieces shared by its three
 * columns: the column shell, sticky group headers, rows, keycaps, "Show <n>
 * more" and empty states. Broadsheet tokens only (NFR-2): one colored signal
 * per row, running is blue, ids in the UI mono face.
 */
import type { ReactNode } from 'react';
import { cn } from '../../lib/utils';
import { RowDot, type RowTone } from '../home/sheet/HomeRow';
import { IssuePeek } from '../issue-detail/IssuePeek';

export function LoopColumn({
  index,
  title,
  count,
  sub,
  focused,
  children,
}: {
  index: number;
  title: string;
  /** A string such as "3+" while the list may miss rows (PAN-7255). */
  count: number | string;
  sub: ReactNode;
  focused: boolean;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      data-testid={`loop-col-${index}`}
      data-focused={focused}
      className={cn(
        'flex min-h-0 flex-col overflow-hidden rounded-[10px] border bg-card shadow-card',
        focused ? 'border-ring' : 'border-border',
      )}
    >
      <header className="border-b border-border px-3.5 pb-2.5 pt-3">
        <h2 className="flex items-baseline gap-2 text-sm font-semibold text-foreground">
          <span className="font-mono-ui text-[11px] font-normal text-faint-foreground">{index + 1}</span>
          {title}
          <span className="text-xs font-normal tabular-nums text-muted-foreground">{count}</span>
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">{sub}</p>
      </header>
      <div className="@container/loop-col min-h-0 flex-1 overflow-y-auto">{children}</div>
    </section>
  );
}

/** A sticky group header: the label, its count and a quiet sub-label. */
export function LoopGroupBar({ label, count, sub }: { label: string; count: number | string; sub?: string }) {
  return (
    <div
      role="heading"
      aria-level={3}
      className="list-group-bar sticky top-0 z-[2] flex items-baseline gap-2 border-b border-t border-border px-3.5 pb-[5px] pt-[7px] text-xs text-body-foreground first:border-t-0"
    >
      <span className="font-medium text-foreground">{label}</span>
      <span className="tabular-nums">{count}</span>
      {sub ? <span className="ml-auto text-faint-foreground">{sub}</span> : null}
    </div>
  );
}

/** A small keycap inside a button or hint ("S", "→"). */
export function Kc({ children }: { children: ReactNode }) {
  return <span className="keycap ml-1 !px-1 !text-[10.5px] leading-4 text-muted-foreground">{children}</span>;
}

export interface LoopRowProps {
  testId: string;
  rowKey: string;
  selected: boolean;
  onSelect: (key: string) => void;
  tone: RowTone;
  /** Replaces the dot (for example a done check). */
  lead?: ReactNode;
  kind: ReactNode;
  title: ReactNode;
  onOpen?: () => void;
  /** The hover card of this issue shows on the row's text, not on its answers and buttons (PAN-8027). */
  peekIssueId?: string;
  body?: ReactNode;
  /** Shown on hover or when the row is selected. */
  actions?: ReactNode;
  /** Always shown (for example Merge). */
  pinnedActions?: ReactNode;
  data?: Record<`data-${string}`, string | undefined>;
}

export function LoopRow({ testId, rowKey, selected, onSelect, tone, lead, kind, title, onOpen, peekIssueId, body, actions, pinnedActions, data }: LoopRowProps) {
  const text = (
    <>
      <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted-foreground">{kind}</div>
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          className="mt-px block max-w-full break-words text-left text-[13px] font-medium leading-snug text-foreground hover:underline hover:underline-offset-[3px]"
        >
          {title}
        </button>
      ) : (
        <div className="mt-px break-words text-[13px] font-medium leading-snug text-foreground">{title}</div>
      )}
    </>
  );
  return (
    <div
      data-testid={testId}
      data-row-key={rowKey}
      aria-selected={selected}
      {...data}
      onMouseDown={() => onSelect(rowKey)}
      className={cn(
        'list-row group relative grid grid-cols-[10px_minmax(0,1fr)_auto] gap-2.5 border-b border-border px-3.5 py-2.5',
        selected && 'bg-accent before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-primary',
      )}
    >
      <span className="flex justify-center pt-1.5">{lead ?? <RowDot tone={tone} />}</span>
      <div className="min-w-0">
        {peekIssueId ? <IssuePeek issueId={peekIssueId} className="block">{text}</IssuePeek> : text}
        {body}
      </div>
      <div className="flex items-start gap-1.5 pt-0.5">
        {actions ? (
          <span className={cn('flex gap-1.5', !selected && 'invisible group-hover:visible group-focus-within:visible')}>{actions}</span>
        ) : null}
        {pinnedActions}
      </div>
    </div>
  );
}

/** "Show <n> more", n being the next step or the rows left, whichever is smaller. */
export function LoopShowMore({ remaining, step, onMore }: { remaining: number; step: number; onMore: () => void }) {
  if (remaining <= 0) return null;
  return (
    <button
      type="button"
      onClick={onMore}
      className="list-row block w-full border-b border-border px-3.5 py-2 text-left text-xs text-muted-foreground hover:text-foreground"
    >
      {`Show ${Math.min(step, remaining)} more`}
    </button>
  );
}

export function LoopEmpty({ title, detail, children }: { title: string; detail: string; children?: ReactNode }) {
  return (
    <div className="px-[18px] py-7 text-center text-[12.5px] text-muted-foreground">
      <p className="mb-0.5 text-[13px] font-medium text-foreground">{title}</p>
      <p>{detail}</p>
      {children ? <div className="mt-3 flex justify-center gap-2">{children}</div> : null}
    </div>
  );
}
