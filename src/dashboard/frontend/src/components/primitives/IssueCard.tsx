import { forwardRef, type FocusEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';

import { cn } from '../../lib/utils';

export type IssueCardPriority = 0 | 1 | 2 | 3 | 4 | number;

export type IssueCardProps = {
  issueId: string;
  priority: IssueCardPriority;
  selected?: boolean;
  /** PAN-1234: keyboard navigation focus — same token classes as Pipeline row focus. */
  focused?: boolean;
  bulkSelected?: boolean;
  stuckCard?: boolean;
  mergeReadyCard?: boolean;
  /** PAN-1779: an agent on this issue is pause-gated — amber, a human must act. */
  pausedCard?: boolean;
  runningCard?: boolean;
  unhealthyCard?: boolean;
  sessionLostCard?: boolean;
  onClick?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
  onPointerEnter?: (event: PointerEvent<HTMLDivElement>) => void;
  onFocusCapture?: (event: FocusEvent<HTMLDivElement>) => void;
  children: ReactNode;
  className?: string;
  testId?: string;
};

const PRIORITY_ACCENT_CLASSES: Record<number, string> = {
  0: 'bg-border',
  1: 'bg-destructive',
  2: 'bg-warning',
  3: 'bg-muted-foreground',
  4: 'bg-border',
};

const IssueCard = forwardRef<HTMLDivElement, IssueCardProps>(function IssueCard({
  issueId,
  priority,
  selected = false,
  focused = false,
  bulkSelected = false,
  stuckCard = false,
  mergeReadyCard = false,
  pausedCard = false,
  runningCard = false,
  unhealthyCard = false,
  sessionLostCard = false,
  onClick,
  onContextMenu,
  onPointerEnter,
  onFocusCapture,
  children,
  className,
  testId,
}, ref) {
  const accent = unhealthyCard || stuckCard
    ? 'bg-destructive'
    : pausedCard
      ? 'bg-warning'
      : mergeReadyCard
        ? 'bg-success'
        : runningCard
          ? 'bg-activity'
          : (PRIORITY_ACCENT_CLASSES[priority] || 'bg-muted-foreground');

  return (
    <div
      ref={ref}
      data-component="issue-card"
      data-issue-id={issueId}
      data-priority={priority}
      data-stuck-card={stuckCard ? 'true' : 'false'}
      data-merge-ready-card={mergeReadyCard ? 'true' : 'false'}
      data-paused-card={pausedCard ? 'true' : 'false'}
      data-testid={testId}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onPointerEnter={onPointerEnter}
      onFocusCapture={onFocusCapture}
      className={cn(
        'group relative overflow-hidden rounded-2xl border cursor-pointer issue-card-surface shadow-sm transition-all',
        sessionLostCard && 'border-warning/50',
        focused
          ? 'ring-2 ring-primary shadow-lg'
          : selected
            ? 'ring-2 [--tw-ring-color:var(--selection-rail,rgb(59_130_246_/_0.5))] shadow-lg'
            : unhealthyCard || stuckCard
              ? 'border-destructive/60 bg-destructive/10 shadow-md'
              : pausedCard
                ? 'border-warning/50 bg-warning/8 shadow-md'
                : mergeReadyCard
                ? 'badge-border-success bg-success/10 shadow-md'
                : bulkSelected
                  ? 'border-primary/50 bg-primary/10 shadow-sm'
                  : 'hover:-translate-y-0.5 border-border/70 hover:border-border hover:shadow-md',
        className,
      )}
    >
      <div className={cn('absolute bottom-[12px] left-0 top-[12px] w-0.5 rounded-r-[2px]', accent)} />
      {children}
    </div>
  );
});

export default IssueCard;
