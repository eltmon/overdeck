/**
 * PAN-5246 / PAN-6327 · the one issue header, shared by both shells.
 *
 * Two blocks (D-1). The meta row: the Stage breadcrumb (`leading`), the issue
 * id, the derived state badge, spend, the next step and the Actions menu
 * (`actions`), then the tracker link and the drawer's close button
 * (`trailing`). No label in it wraps. Under it the title, on its own row, at
 * most two lines, with the full title in its `title` attribute. Row C (the
 * pipeline steps, the status sentence and the chips) is the pipeline strip in
 * `IssueDetail`. The drawer renders the title as an h2; the Stage tab renders
 * it as the page's subject (h1). The root is a container-query context, so the
 * action buttons can drop their outlined alternatives in a narrow pane.
 */
import type { ReactNode } from 'react';

import type { SessionAgent } from '../../lib/agentConversation';
import { IssueHeaderTitle } from './IssueHeaderTitle';
import { IssueCostChip, IssueStateBadge } from './IssueHeaderFacts';
import type { IssueRecordStatus } from './useIssueRecord';

export interface IssueTitleRowProps {
  issueId: string;
  /** The title the shell resolved; null shows IssueHeaderTitle's skeleton or hint. */
  title: string | null;
  titleStatus: IssueRecordStatus;
  agents: readonly SessionAgent[];
  trackerStatus?: string | null;
  /** The drawer is a dialog section (h2); the Stage tab is the page's subject (h1). */
  heading?: 'h1' | 'h2';
  /** Before the id: the Stage breadcrumb. */
  leading?: ReactNode;
  /** The next step and the Actions menu. */
  actions: ReactNode;
  /** After the actions: the tracker link, and the drawer's close button. */
  trailing?: ReactNode;
  /** Under the title: why the last start failed. */
  notice?: ReactNode;
}

export function IssueTitleRow({ issueId, title, titleStatus, agents, trackerStatus, heading: Heading = 'h2', leading, actions, trailing, notice }: IssueTitleRowProps) {
  return (
    <div data-component="issue-title-row" className="@container pl-[20px] pr-[16px] pt-[8px]">
      <div data-row="meta" className="flex min-h-[30px] flex-wrap items-center gap-x-[10px] gap-y-[4px]">
        {leading}
        <span className="shrink-0 font-mono-ui text-[12px] text-muted-foreground">{issueId}</span>
        <IssueStateBadge issueId={issueId} agents={agents} trackerStatus={trackerStatus} />
        <span className="flex-1" />
        <IssueCostChip issueId={issueId} />
        {actions}
        {trailing}
      </div>
      {/* Margins, not padding: line-clamp with bottom padding shows a clipped third line. */}
      <Heading title={title ?? undefined} className="mb-[6px] mt-[4px] line-clamp-2 break-words font-display text-[15px] font-semibold leading-[1.3] tracking-[-0.012em] text-foreground">
        <IssueHeaderTitle issueId={issueId} title={title} status={titleStatus} />
      </Heading>
      {notice}
    </div>
  );
}
