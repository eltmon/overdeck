/**
 * PAN-5246 / PAN-6327 · the one issue header, shared by both shells.
 *
 * Two blocks (D-1). The meta row: the Stage breadcrumb (`leading`), the issue
 * id, the derived state badge, spend, the Actions menu (`actions`), then the
 * tracker link (`trailing`) and the drawer's close button (`close`). No label in it
 * wraps. Under it the title, on its own row, at most two lines, with the full
 * title in its `title` attribute. The pipeline steps and the chips are the
 * strip in `IssueDetail`; the status sentence and the one next step are
 * `IssueTopBand` under it (PAN-8026). The drawer renders the title as an h2;
 * the Stage tab renders it as the page's subject (h1).
 */
import type { ReactNode } from 'react';

import type { SessionAgent } from '../../lib/agentConversation';
import { issueWorkspaceRows, useWorkspaceRegistry } from '../frame/workspaceRegistry';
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
  /** The Actions menu. */
  actions: ReactNode;
  /** After the actions: the tracker link and "Full page". */
  trailing?: ReactNode;
  /** The drawer's close button: it stays at the top right when the rest of the row breaks. */
  close?: ReactNode;
  /** Under the title: why the last start failed. */
  notice?: ReactNode;
}

/** For an issue that the tracker does not answer for: the title its workspace keeps, else the hint (PAN-8029). Mounts only then. */
function WorkspaceTitle({ issueId, status }: { issueId: string; status: IssueRecordStatus }) {
  const title = issueWorkspaceRows(useWorkspaceRegistry(), issueId).find((row) => row.title)?.title ?? null;
  return <IssueHeaderTitle issueId={issueId} title={title} status={status} />;
}

export function IssueTitleRow({ issueId, title, titleStatus, agents, trackerStatus, heading: Heading = 'h2', leading, actions, trailing, close, notice }: IssueTitleRowProps) {
  return (
    <div data-component="issue-title-row" className="@container pl-[20px] pr-[16px] pt-[8px]">
      <div data-row="meta" className="flex items-start gap-x-[10px]">
        <div className="flex min-h-[30px] min-w-0 flex-1 flex-wrap items-center gap-x-[10px] gap-y-[4px]">
          {leading}
          <span className="shrink-0 font-mono-ui text-[12px] text-muted-foreground">{issueId}</span>
          <IssueStateBadge issueId={issueId} agents={agents} trackerStatus={trackerStatus} />
          <span className="flex-1" />
          <IssueCostChip issueId={issueId} />
          {actions}
          {trailing}
        </div>
        {close && <div className="flex h-[30px] shrink-0 items-center">{close}</div>}
      </div>
      {/* Margins, not padding: line-clamp with bottom padding shows a clipped third line. */}
      <Heading title={title ?? undefined} className="mb-[6px] mt-[4px] line-clamp-2 break-words font-display text-[15px] font-semibold leading-[1.3] tracking-[-0.012em] text-foreground">
        {!title && (titleStatus === 'not-found' || titleStatus === 'unavailable')
          ? <WorkspaceTitle issueId={issueId} status={titleStatus} />
          : <IssueHeaderTitle issueId={issueId} title={title} status={titleStatus} />}
      </Heading>
      {notice}
    </div>
  );
}
