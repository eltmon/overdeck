/**
 * PAN-8029: the tab "Repositories" of an issue over several repositories.
 *
 * Left: "Part of <EPIC>", the merge status (a meter of merged pull requests, the
 * attention rows and the one primary action) and the table of repositories with
 * its two actions. Right (340px): the ticket facts. "Gather PRs by key" opens the
 * gather panel, which `IssueDetail` renders above the tab. Once every pull
 * request merged, the two actions hide.
 *
 * Data: `GET /api/issues/:id/members` through `useIssueRepositories`, the
 * tracker's issue from the dashboard store and the issue's cost record. The kept
 * epics (PAN-7139) say what the pull requests wait for; it is changed on the
 * epic's page.
 */
import { useState, type ReactNode } from 'react';
import { CheckCircle2, ExternalLink, GitMerge, Plus, Search } from 'lucide-react';

import { formatCost } from '../../lib/displayCurrency';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useDashboardStore, useDerivedIssueState } from '../../lib/store';
import { cn } from '../../lib/utils';
import { useIssueCostsQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { waitsOfPullRequests } from '../epics/epicModel';
import { useEpicList } from '../epics/useEpicList';
import { SIGNAL_DOT_CLASSES } from '../frame/ticketWorkspaces';
import { TicketRepositoryTable } from '../workspace/TicketRepositoryTable';
import { trackerName } from '../../lib/ticketStatus';
import { attentionRows, memberMergeState, mergeFootnote, trackerOwnsStatus, type AttentionRow } from '../workspace/ticketWorkspaceText';
import { AddRepositoryPanel, MEMBERS_RETRY_MS } from './AddMemberRepository';
import type { MemberChangesResponse, MemberChangesRow } from './MemberChanges';
import { PartOfEpics } from './PartOfEpics';
import { useIssueRepositories } from './useIssueRepositories';

function ChipButton({ children, onClick, pressed, testId }: { children: ReactNode; onClick: () => void; pressed?: boolean; testId: string }) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-expanded={pressed}
      onClick={onClick}
      className={cn('inline-flex h-8 items-center gap-[6px] rounded-md border border-dashed border-border px-3 text-[12px] text-foreground hover:bg-accent', pressed && 'border-solid bg-muted')}
    >
      {children}
    </button>
  );
}

function AttentionItem({ row }: { row: AttentionRow }) {
  return (
    <li data-testid="ticket-merge-attention" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border py-2.5 text-[13px]">
      <span aria-hidden className={cn('inline-block h-[6px] w-[6px] shrink-0 rounded-full', SIGNAL_DOT_CLASSES[row.tone])} />
      <span className="min-w-0 flex-1 text-foreground">
        {row.lead ? <span className="font-medium">{row.lead} </span> : null}{row.text}
      </span>
      {row.action ? (
        <a
          href={row.action.href}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(
            'inline-flex shrink-0 items-center gap-[4px] rounded-md px-2 py-1 text-[12px]',
            row.action.primary ? 'bg-primary text-primary-foreground hover:brightness-110' : 'border border-border text-foreground hover:bg-accent',
          )}
        >
          {row.action.label}<ExternalLink aria-hidden className="h-3 w-3" />
        </a>
      ) : null}
    </li>
  );
}

function MergeStatusPanel({ issueId, tracker, trackerStatus, ownsStatus, members, landed, required, response }: {
  issueId: string;
  tracker: string;
  /** The ticket's status as its tracker names it. */
  trackerStatus: string | undefined;
  /** PAN-6979: the tracker's own workflow owns the status, so the panel shows it beside the merge facts. */
  ownsStatus: boolean;
  members: readonly MemberChangesRow[];
  landed: number;
  required: number;
  response: MemberChangesResponse;
}) {
  const allMerged = required > 0 && landed >= required;
  const rows = allMerged ? [] : attentionRows(members, response.blockers ?? []);
  const merged = members.filter((member) => memberMergeState(member).kind === 'merged').length;
  return (
    <section data-testid="ticket-merge-status" aria-label="Merge status" className="rounded-md border border-border bg-card px-4 pt-3 pb-1">
      <div className="flex items-center gap-2">
        {allMerged ? <CheckCircle2 aria-hidden className="h-4 w-4 text-success" /> : <GitMerge aria-hidden className="h-4 w-4 text-muted-foreground" />}
        <h2 data-testid="ticket-merge-summary" className="text-[14px] font-medium text-foreground">
          {allMerged ? `All ${required} PRs merged.` : `${landed} of ${required} PRs merged`}
        </h2>
        {ownsStatus ? (
          <span data-testid="ticket-tracker-status" className="ml-auto text-[12px] text-muted-foreground">
            {tracker === 'the tracker' ? 'Tracker' : tracker} status: <span className="text-foreground">{trackerStatus ?? 'unknown'}</span>
          </span>
        ) : null}
      </div>
      <div aria-hidden className="mt-2 flex gap-1">
        {Array.from({ length: Math.max(required, 1) }, (_, index) => (
          <span key={index} className={cn('h-[3px] flex-1 rounded-sm', index < Math.max(landed, merged) ? 'bg-success' : 'bg-border')} />
        ))}
      </div>
      <p data-testid="ticket-merge-footnote" className="mt-2 pb-2 text-[12px] text-muted-foreground">
        {mergeFootnote({ issueId, tracker, allMerged, ownsStatus, gathered: members.length > 0 && members.every((member) => member.adopted === true) })}
      </p>
      {rows.length > 0 ? <ul>{rows.map((row) => <AttentionItem key={row.key} row={row} />)}</ul> : null}
    </section>
  );
}

function FactsPanel({ rows }: { rows: Array<{ label: string; value: ReactNode; testId?: string }> }) {
  return (
    <section aria-label="Ticket" className="space-y-2">
      <h2 className="text-[15px] font-medium text-foreground">Ticket</h2>
      <dl className="overflow-hidden rounded-md border border-border bg-card">
        {rows.map((row) => (
          <div key={row.label} className="flex items-baseline gap-3 border-t border-border px-3 py-2 text-[13px] first:border-t-0">
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd data-testid={row.testId} className="ml-auto min-w-0 truncate text-right text-foreground">{row.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function RepositoriesTab({ issueId, onOpenTab }: { issueId: string; onOpenTab: (tab: 'gather') => void }) {
  const { state, members, response, refetch } = useIssueRepositories(issueId);
  const issue = useDashboardStore((store) => issueByIdentifier(store.issuesRaw, issueId));
  // PAN-7108: the tracker's own status. `issue.status` can be Overdeck's "Verifying" for a merged, open ticket.
  const trackerStatus = useDerivedIssueState(issueId)?.ticket?.status ?? issue?.rawTrackerState ?? issue?.status;
  const costs = useIssueCostsQuery(issueId);
  const waits = waitsOfPullRequests(useEpicList(), members.flatMap((member) => member.pr?.url ?? member.prUrl ?? []));
  const [adding, setAdding] = useState(false);

  if (state === 'loading') return <p className="text-[13px] text-muted-foreground">Loading repositories…</p>;
  if (state === 'unreadable' || state === 'failed') {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-border bg-card px-4 py-3">
        <p data-testid="ticket-members-error" className="min-w-[200px] flex-1 text-[13px] text-destructive-foreground">
          Overdeck could not read {issueId}'s repositories, so its PRs and merge status are not shown.{' '}
          {state === 'failed' ? `This page asks again every ${MEMBERS_RETRY_MS / 1000} seconds.` : 'If its membership record is damaged, an operator repairs it; then reload this page.'}
        </p>
        {state === 'failed' ? <ChipButton testId="ticket-members-retry" onClick={refetch}>Try again</ChipButton> : null}
      </div>
    );
  }

  const tracker = trackerName(issue?.source);
  const required = response.requiredCount ?? members.length;
  const landed = response.landedCount ?? members.filter((member) => memberMergeState(member).kind === 'merged').length;
  const prCount = members.filter((member) => member.pr || member.prUrl).length;
  const allMerged = required > 0 && landed >= required;
  const cost = costs.data ? costs.data.resolvedTotalCost ?? costs.data.totalCost : null;
  const openGather = () => onOpenTab('gather');

  return (
    <div data-testid="repositories-tab" className="@container">
      <div className="grid grid-cols-1 gap-7 @[1080px]:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-6">
          <PartOfEpics issueId={issueId} />
          {prCount > 0 ? (
            <MergeStatusPanel issueId={issueId} tracker={tracker} trackerStatus={trackerStatus} ownsStatus={response.trackerOwnsStatus ?? trackerOwnsStatus(issue?.source, members)} members={members} landed={landed} required={required} response={response} />
          ) : null}
          <section aria-label="Repositories" className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-medium text-foreground">Repositories</h2>
              <span className="font-mono-ui text-[12px] text-muted-foreground">{members.length}</span>
              {!allMerged ? (
                <div className="ml-auto flex flex-wrap gap-2">
                  <ChipButton testId="ticket-gather-prs" onClick={openGather}>
                    <Search aria-hidden className="h-3.5 w-3.5" />Gather PRs by key
                  </ChipButton>
                  <ChipButton testId="ticket-add-repository" pressed={adding} onClick={() => setAdding(!adding)}>
                    <Plus aria-hidden className="h-3.5 w-3.5" />Add repository
                  </ChipButton>
                </div>
              ) : null}
            </div>
            {adding ? (
              <div data-testid="ticket-add-repository-panel" className="rounded-md border border-border bg-card p-4">
                <AddRepositoryPanel issueId={issueId} onDone={() => setAdding(false)} />
              </div>
            ) : null}
            <TicketRepositoryTable members={members} waits={waits} />
            {prCount === 0 && !allMerged ? (
              <div data-testid="ticket-workspace-empty" className="rounded-md border border-dashed border-border px-5 py-4">
                <h3 className="text-[14px] font-medium text-foreground">No pull requests are gathered yet</h3>
                <p className="mt-1 max-w-[560px] text-[13px] text-muted-foreground">
                  {issueId} has {members.length} repositories so far. If PRs for this ticket already exist in other repositories, gather them by the ticket key. To start new work in another repository, add it.
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button type="button" data-testid="ticket-empty-gather" onClick={openGather} className="inline-flex items-center gap-[6px] rounded-md bg-primary px-3 py-1.5 text-[13px] font-medium text-primary-foreground hover:brightness-110">
                    <Search aria-hidden className="h-3.5 w-3.5" />Gather PRs for {issueId}
                  </button>
                  <button type="button" onClick={() => setAdding(true)} className="inline-flex items-center gap-[6px] rounded-md border border-border px-3 py-1.5 text-[13px] text-foreground hover:bg-accent">
                    <Plus aria-hidden className="h-3.5 w-3.5" />Add repository
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        </div>
        <div className="min-w-0">
          <FactsPanel
            rows={[
              { label: `${tracker === 'the tracker' ? 'Tracker' : tracker} status`, value: trackerStatus ?? 'Unknown' },
              { label: 'Assignee', value: issue?.assignee?.name ?? 'Unassigned' },
              { label: 'Home project', value: <span className="font-mono-ui">{response.home ?? 'Unknown'}</span> },
              { label: 'Projects', value: <span className="font-mono-ui">{members.length}</span> },
              { label: 'Cost so far', testId: 'ticket-workspace-cost', value: <span className="font-mono-ui tabular-nums text-signal-cost-foreground">{cost === null ? '—' : formatCost(cost)}</span> },
            ]}
          />
        </div>
      </div>
    </div>
  );
}
