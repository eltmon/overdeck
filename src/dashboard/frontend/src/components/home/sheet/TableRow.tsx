/**
 * PAN-6033 — the Advanced Home table row: lead dot or icon, issue id, what
 * (title plus one muted line), who, when, actions. At 640 px and wider the
 * cells line up under a `TableHead`; below that the row stacks.
 */
import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '../../../lib/utils';

const GRID = 'grid grid-cols-[14px_minmax(0,1fr)] gap-x-3 px-3.5 sm:grid-cols-[14px_72px_minmax(0,1fr)_168px_64px_auto]';
/** Below 640 px every cell after the lead stacks in the second column. */
const CELL = 'col-start-2 min-w-0 sm:col-start-auto';

export function TableHead({ what, who, when }: { what: string; who: string; when: string }) {
  return (
    <div className={cn(GRID, 'list-group-bar hidden py-1.5 text-[11.5px] text-muted-foreground sm:grid')}>
      <span />
      <span>Issue</span>
      <span>{what}</span>
      <span>{who}</span>
      <span className="text-right">{when}</span>
      <span />
    </div>
  );
}

export interface TableRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'id'> {
  lead?: ReactNode;
  id?: ReactNode;
  title: ReactNode;
  onOpen?: () => void;
  sub?: ReactNode;
  who?: ReactNode;
  when?: ReactNode;
  actions?: ReactNode;
}

export function TableRow({ lead, id, title, onOpen, sub, who, when, actions, children, className, ...rest }: TableRowProps) {
  return (
    <div className={cn(GRID, 'list-row items-start py-2.5 text-[13px] sm:items-center', className)} {...rest}>
      <span className="row-span-4 flex justify-center pt-1.5 sm:row-span-1 sm:pt-0">{lead}</span>
      <span className={cn(CELL, 'font-mono-ui text-[11.5px] text-muted-foreground')}>{id}</span>
      <div className={CELL}>
        {onOpen ? (
          <button
            type="button"
            onClick={onOpen}
            className="block max-w-full truncate text-left font-medium text-foreground hover:underline hover:underline-offset-[3px] max-sm:whitespace-normal"
          >
            {title}
          </button>
        ) : (
          <div className="truncate font-medium text-foreground max-sm:whitespace-normal">{title}</div>
        )}
        {sub && <div className="truncate text-xs text-muted-foreground max-sm:whitespace-normal">{sub}</div>}
        {children}
      </div>
      <span className={cn(CELL, 'truncate font-mono-ui text-[11.5px] text-body-foreground')}>{who}</span>
      <span className={cn(CELL, 'font-mono-ui text-[11.5px] text-muted-foreground sm:text-right')}>{when}</span>
      <div className={cn(CELL, 'mt-1.5 flex flex-wrap items-center gap-1.5 sm:mt-0 sm:justify-end')}>{actions}</div>
    </div>
  );
}
