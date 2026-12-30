/**
 * PAN-6033 — the Advanced Home table row: lead dot or icon, issue id, what
 * (title plus one muted line), who, when, actions. From 760 px of page width
 * the cells line up under a `TableHead`; below that the row stacks.
 */
import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '../../../lib/utils';
import { IssuePeek } from '../../issue-detail/IssuePeek';
import { IssueOpener } from '../../issue-link/IssueOpener';

const GRID = 'grid grid-cols-[14px_minmax(0,1fr)] gap-x-3 px-3.5 @[760px]/home:grid-cols-[14px_72px_minmax(150px,1fr)_168px_64px_auto]';
/** Below 760 px of page width every cell after the lead stacks in the second column. */
const CELL = 'col-start-2 min-w-0 @[760px]/home:col-start-auto';

export function TableHead({ what, who, when }: { what: string; who: string; when: string }) {
  return (
    <div className={cn(GRID, 'list-group-bar hidden py-1.5 text-[11.5px] text-muted-foreground @[760px]/home:grid')}>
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
  /** The hover card of this issue shows on the title and the line under it. */
  peekIssueId?: string;
  sub?: ReactNode;
  who?: ReactNode;
  when?: ReactNode;
  actions?: ReactNode;
}

export function TableRow({ lead, id, title, onOpen, peekIssueId, sub, who, when, actions, children, className, ...rest }: TableRowProps) {
  const text = (
    <>
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          className="block max-w-full truncate whitespace-normal text-left font-medium text-foreground hover:underline hover:underline-offset-[3px] @[760px]/home:whitespace-nowrap"
        >
          {title}
        </button>
      ) : (
        <div className="truncate whitespace-normal font-medium text-foreground @[760px]/home:whitespace-nowrap">{title}</div>
      )}
      {sub && <div className="truncate whitespace-normal text-xs text-muted-foreground @[760px]/home:whitespace-nowrap">{sub}</div>}
    </>
  );
  return (
    <div className={cn(GRID, 'list-row items-start py-2.5 text-[13px] @[760px]/home:items-center', className)} {...rest}>
      <span className="row-span-4 flex justify-center pt-1.5 @[760px]/home:row-span-1 @[760px]/home:pt-0">{lead}</span>
      <div className={cn(CELL, 'font-mono-ui text-[11.5px] text-muted-foreground')}>
        {peekIssueId && id === peekIssueId ? <IssueOpener issueId={peekIssueId} /> : id}
      </div>
      <div className={CELL} data-testid="home-row-title">
        {peekIssueId ? <IssuePeek issueId={peekIssueId} className="block">{text}</IssuePeek> : text}
        {children}
      </div>
      <span className={cn(CELL, 'truncate font-mono-ui text-[11.5px] text-body-foreground')}>{who}</span>
      <span className={cn(CELL, 'font-mono-ui text-[11.5px] text-muted-foreground @[760px]/home:text-right')}>{when}</span>
      <div className={cn(CELL, 'mt-1.5 flex flex-wrap items-center gap-1.5 @[760px]/home:mt-0 @[760px]/home:justify-end')}>{actions}</div>
    </div>
  );
}
