import { ExternalLink } from 'lucide-react';

import { trackerIssueUrl } from '../../lib/issueLinks';
import { cn } from '../../lib/utils';

/** The icon link to an issue on its tracker (PAN-1610), beside a click that opens the drawer. Absent without an address. */
export function TrackerButton({ issueId, url, className, 'data-testid': testId = 'issue-tracker-link' }: {
  issueId: string;
  /** The tracker's own address when it is known; else it is derived from the prefix. */
  url?: string | null;
  className?: string;
  'data-testid'?: string;
}) {
  const href = trackerIssueUrl(issueId, url);
  if (!href) return null;
  const label = `Open ${issueId} on its tracker`;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-testid={testId}
      title={label}
      aria-label={label}
      className={cn('inline-flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-[var(--radius)] border border-border text-body-foreground transition-colors hover:bg-accent hover:text-foreground', className)}
      onClick={(event) => event.stopPropagation()}
    >
      <ExternalLink aria-hidden className="h-[14px] w-[14px]" />
    </a>
  );
}
