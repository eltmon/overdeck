/** The frame that the rows of Work, Merge share (PAN-8036). On a narrow page the buttons stand under the title. */
import type { ReactNode } from 'react';
import { IssueOpener } from '../../issue-link/IssueOpener';
import { TrackerButton } from '../../issue-link/TrackerButton';

/** What every row knows of its issue. */
export interface MergeRowIssue {
  issueId: string;
  title: string;
  trackerUrl?: string;
  /** The acceptance results of its pull request, when its project has them (PAN-8037). */
  acceptance?: ReactNode;
}

export interface MergeRowProps extends MergeRowIssue {
  testId?: string;
  /** Beside the number. */
  aside?: ReactNode;
  /** Under the title. */
  facts?: ReactNode;
  actions?: ReactNode;
  /** Under all of it, as wide as the row. */
  children?: ReactNode;
}

/** The number and the title open the drawer; the tracker has a button of its own (PAN-8027). */
export function MergeRow({ issueId, title, trackerUrl, acceptance, testId, aside, facts, actions, children }: MergeRowProps) {
  return (
    // `data-issue-id`: the focus returns here when the drawer closes.
    <li data-issue-id={issueId} data-testid={testId} className="rounded-lg border border-border bg-card p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-4">
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <IssueOpener issueId={issueId} trackerUrl={trackerUrl} title={title} className="font-mono text-xs text-primary" />
            <TrackerButton issueId={issueId} url={trackerUrl} />
            {aside}
          </div>
          <IssueOpener issueId={issueId} trackerUrl={trackerUrl} title={title} className="block w-fit max-w-full break-words text-sm text-foreground sm:truncate">
            {title}
          </IssueOpener>
          {facts}
          {acceptance ? <div className="mt-1">{acceptance}</div> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2 sm:shrink-0">{actions}</div> : null}
      </div>
      {children}
    </li>
  );
}
