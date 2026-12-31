import type { ReactNode } from 'react';
import { cn } from '../../../lib/utils';
import { IssueAnchor } from '../../issue-link/IssueAnchor';

const CLICKABLE = 'block w-fit max-w-full text-left hover:underline hover:underline-offset-[3px]';

/**
 * The title of a row: a link when a click opens the issue, a button when it opens something else (PAN-8072).
 * Enter on a selected row of Home presses it (PAN-8037).
 */
export function RowTitle({ issueId, onOpen, className, children }: {
  issueId?: string | null;
  onOpen?: () => void;
  className: string;
  children: ReactNode;
}) {
  if (!onOpen) return <div className={className}>{children}</div>;
  if (!issueId) return <button type="button" data-key="open" onClick={onOpen} className={cn(CLICKABLE, className)}>{children}</button>;
  return <IssueAnchor data-key="open" issueId={issueId} onOpen={onOpen} className={cn(CLICKABLE, className)}>{children}</IssueAnchor>;
}
