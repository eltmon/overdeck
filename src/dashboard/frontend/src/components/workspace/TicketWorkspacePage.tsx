/**
 * PAN-6979 · the ticket workspace page: one ticket's work across every
 * registered project it spans, built from the approved design
 * (https://github.com/eltmon/overdeck/issues/6979#issuecomment-7931554125).
 *
 * Header: a "Workspaces" back link, the ticket key · tracker · tracker status,
 * the title, a summary line and "Open in <tracker>". Left column: the merge
 * status panel (a meter of merged member PRs, the attention rows and the one
 * primary action), then Repositories with the inline "Gather PRs by key"
 * (`GatherTicketWork`) and "Add repository" panels and the repository table. Right column (340px): Conversations and the
 * ticket facts. With no member PR yet, an empty-state panel offers the same
 * actions. Once every member PR merged, the add actions hide.
 *
 * Data: `GET /api/issues/:id/members` (members, PR review and mergeability,
 * blockers, counts), `useTicketConversations`, the tracker issue from the
 * dashboard store and the issue's cost record. Nothing here reads a flag.
 * The kept epics (PAN-7139) say which epic the ticket is part of and what its
 * PRs wait for; both are changed on the epic's page.
 */
import { useState, type ReactNode } from 'react';
import { CheckCircle2, ChevronLeft, ExternalLink, GitMerge, Plus, Search } from 'lucide-react';

import { formatCost } from '../../lib/displayCurrency';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useOpenClaim, workspaceClaim } from '../../lib/openProjects';
import { useDashboardStore, useDerivedIssueState } from '../../lib/store';
import { cn } from '../../lib/utils';
import { waitsOfPullRequests } from '../epics/epicModel';
import { navigateToEpic } from '../epics/openEpic';
import { useEpicList } from '../epics/useEpicList';
import { useIssueCostsQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { AddRepositoryPanel, useIssueMembers } from '../issue-detail/AddMemberRepository';
import type { MemberChangesResponse, MemberChangesRow } from '../issue-detail/MemberChanges';
import { useTicketConversations } from '../issue-detail/useIssueConversations';
import { SIGNAL_DOT_CLASSES } from '../frame/ticketWorkspaces';
import { GatherTicketWork } from './GatherTicketWork';
import { TicketConversationsPanel } from './TicketConversationsPanel';
import { TicketRepositoryTable } from './TicketRepositoryTable';
import { attentionRows, homeOnlyMembers, memberMergeState, mergeFootnote, trackerName, trackerOwnsStatus, type AttentionRow, type HomePrFacts } from './ticketWorkspaceText';

export interface TicketWorkspaceInfo {
  id: string;
  issueId: string;
  title: string | null;
  lastAccessedAt?: number;
  /** The workspace's own project, path and branches: the home row of a ticket with no membership record. */
  projectId?: string;
  path?: string;
  branchName?: string | null;
  parentBranch?: string | null;
}

export interface TicketWorkspacePageProps {
  workspace: TicketWorkspaceInfo;
  onBack: () => void;
  /** Extra header actions (the workspace view adds its own). */
  headerActions?: ReactNode;
  /** PAN-7144: open with the gather panel showing. */
  gather?: boolean;
}

function ChipButton({ children, onClick, pressed, testId }: { children: ReactNode; onClick: () => void; pressed: boolean; testId: string }) {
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

export function TicketWorkspacePage({ workspace, onBack, headerActions, gather = false }: TicketWorkspacePageProps) {
  const issueId = workspace.issueId;
  useOpenClaim(workspaceClaim(workspace));
  const issue = useDashboardStore((state) => issueByIdentifier(state.issuesRaw, issueId));
  const { data, isPending } = useIssueMembers(issueId);
  // An ordinary ticket answers 200 with no members; null means the read itself failed (an unreadable record answers 409).
  const membersFailed = !isPending && data == null;
  const response = (data ?? { issueId, home: null }) as MemberChangesResponse;
  const derivedPr = useDashboardStore((state) => state.derivedIssueStateByIssueId[issueId.toUpperCase()]?.pr) as HomePrFacts | undefined;
  const derived = useDerivedIssueState(issueId.toUpperCase());
  // PAN-7108: the tracker's own status, from the derived state the issue page
  // already reads. Correct for all three trackers, unlike issue.rawTrackerState
  // (Rally-only on some badges) or issue.status (Overdeck's own "Verifying"
  // projection for a merged, open ticket).
  const trackerStatus = derived?.ticket?.status ?? issue?.rawTrackerState ?? issue?.status;
  const listed = [...(response.members ?? [])].sort((a, b) => Number(b.isHome) - Number(a.isHome));
  // An ordinary ticket has no membership record: its one row is the workspace's own branch and PR.
  const homeKey = response.home ?? workspace.projectId ?? null;
  const members = listed.length > 0 ? listed : homeOnlyMembers({
    home: homeKey,
    branch: workspace.branchName ?? `feature/${issueId.toLowerCase()}`,
    targetBranch: workspace.parentBranch ?? 'main',
    path: workspace.path,
    pr: derivedPr ?? null,
  });
  const conversations = useTicketConversations(issueId, workspace.path);
  const costs = useIssueCostsQuery(issueId);
  const epics = useEpicList();
  const ownEpics = epics.filter((epic) => epic.ticketKeys?.some((key) => key.toUpperCase() === issueId.toUpperCase()));
  const waits = waitsOfPullRequests(epics, members.flatMap((member) => member.pr?.url ?? member.prUrl ?? []));
  const [panel, setPanel] = useState<'gather' | 'add' | null>(gather ? 'gather' : null);

  const tracker = trackerName(issue?.source);
  const title = workspace.title ?? issue?.title ?? issueId;
  const required = response.requiredCount ?? members.length;
  const landed = response.landedCount ?? members.filter((member) => memberMergeState(member).kind === 'merged').length;
  const prCount = members.filter((member) => member.pr || member.prUrl).length;
  const allMerged = required > 0 && landed >= required;
  const cost = costs.data ? costs.data.resolvedTotalCost ?? costs.data.totalCost : null;
  const summary = [
    `${members.length} ${members.length === 1 ? 'repository' : 'repositories'}`,
    prCount === 0 ? 'no PRs yet' : `${landed} of ${required} PRs merged`,
    `${conversations.length} ${conversations.length === 1 ? 'conversation' : 'conversations'}`,
    workspace.lastAccessedAt ? `updated ${formatRelativeTime(new Date(workspace.lastAccessedAt), new Date())}` : null,
  ].filter(Boolean).join(' · ');

  return (
    <div data-testid="ticket-workspace-page" className="@container h-full w-full overflow-y-auto">
      <div className="mx-auto max-w-[1440px] px-4 py-5 @[720px]:px-8">
        <button type="button" onClick={onBack} data-testid="ticket-workspace-back" className="inline-flex items-center gap-[4px] text-[13px] text-muted-foreground hover:text-foreground">
          <ChevronLeft aria-hidden className="h-3.5 w-3.5" />Workspaces
        </button>
        <div className="mt-3 flex flex-wrap items-start gap-4">
          <div className="min-w-0 flex-1 basis-[420px]">
            <div className="text-[12px] text-muted-foreground">
              <span className="font-mono-ui text-foreground">{issueId}</span>
              <span> · {tracker === 'the tracker' ? 'Tracker' : tracker}</span>
              {trackerStatus ? <span> · {trackerStatus}</span> : null}
            </div>
            {ownEpics.length > 0 ? (
              <div data-testid="ticket-epics" className="mt-[2px] flex flex-wrap gap-x-3 text-[12px] text-muted-foreground">
                {ownEpics.map((epic) => (
                  <button key={epic.key} type="button" title={epic.title ?? undefined} onClick={() => navigateToEpic(epic.key)} className="hover:text-foreground hover:underline">
                    Part of <span className="font-mono-ui">{epic.key}</span>
                  </button>
                ))}
              </div>
            ) : null}
            <h1 className="mt-1 text-[26px] font-medium leading-tight tracking-tight text-foreground">{title}</h1>
            <p data-testid="ticket-workspace-summary" className="mt-1 font-mono-ui text-[12px] text-muted-foreground">{summary}</p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {headerActions}
            {issue?.url ? (
              <a href={issue.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-[6px] rounded-md border border-border px-3 py-1.5 text-[13px] text-foreground hover:bg-accent">
                Open in {tracker === 'the tracker' ? 'tracker' : tracker}<ExternalLink aria-hidden className="h-3.5 w-3.5" />
              </a>
            ) : null}
          </div>
        </div>

        <div className="mt-6 grid grid-cols-1 gap-7 @[1080px]:grid-cols-[minmax(0,1fr)_340px]">
          <div className="min-w-0 space-y-6">
            {isPending ? <p className="text-[13px] text-muted-foreground">Loading repositories…</p> : null}
            {membersFailed ? (
              <p data-testid="ticket-members-error" role="alert" className="rounded-md border border-border bg-card px-4 py-3 text-[13px] text-destructive-foreground">
                Overdeck could not read {issueId}'s repositories, so its PRs and merge status are not shown. If its membership record is damaged, an operator repairs it; then reload this page.
              </p>
            ) : null}
            {!isPending && !membersFailed && prCount > 0 ? (
              <MergeStatusPanel issueId={issueId} tracker={tracker} trackerStatus={trackerStatus} ownsStatus={response.trackerOwnsStatus ?? trackerOwnsStatus(issue?.source, members)} members={members} landed={landed} required={required} response={response} />
            ) : null}
            {!isPending && !membersFailed ? (
              <section aria-label="Repositories" className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[15px] font-medium text-foreground">Repositories</h2>
                  <span className="font-mono-ui text-[12px] text-muted-foreground">{members.length}</span>
                  {!allMerged ? (
                    <div className="ml-auto flex flex-wrap gap-2">
                      <ChipButton testId="ticket-gather-prs" pressed={panel === 'gather'} onClick={() => setPanel(panel === 'gather' ? null : 'gather')}>
                        <Search aria-hidden className="h-3.5 w-3.5" />Gather PRs by key
                      </ChipButton>
                      <ChipButton testId="ticket-add-repository" pressed={panel === 'add'} onClick={() => setPanel(panel === 'add' ? null : 'add')}>
                        <Plus aria-hidden className="h-3.5 w-3.5" />Add repository
                      </ChipButton>
                    </div>
                  ) : null}
                </div>
                {panel === 'gather' ? <GatherTicketWork issueId={issueId} members={members} onClose={() => setPanel(null)} /> : null}
                {panel === 'add' ? (
                  <div data-testid="ticket-add-repository-panel" className="rounded-md border border-border bg-card p-4">
                    <AddRepositoryPanel issueId={issueId} onDone={() => setPanel(null)} />
                  </div>
                ) : null}
                {members.length > 0 ? <TicketRepositoryTable members={members} waits={waits} /> : null}
                {prCount === 0 && !allMerged && panel !== 'gather' ? (
                  <div data-testid="ticket-workspace-empty" className="rounded-md border border-dashed border-border px-5 py-4">
                    <h3 className="text-[14px] font-medium text-foreground">No pull requests are gathered yet</h3>
                    <p className="mt-1 max-w-[560px] text-[13px] text-muted-foreground">
                      {issueId} has {members.length === 1 ? 'one repository so far' : `${members.length} repositories so far`}. If PRs for this ticket already exist in other repositories, gather them by the ticket key. To start new work in another repository, add it.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" data-testid="ticket-empty-gather" onClick={() => setPanel('gather')} className="inline-flex items-center gap-[6px] rounded-md bg-primary px-3 py-1.5 text-[13px] font-medium text-primary-foreground hover:brightness-110">
                        <Search aria-hidden className="h-3.5 w-3.5" />Gather PRs for {issueId}
                      </button>
                      <button type="button" onClick={() => setPanel('add')} className="inline-flex items-center gap-[6px] rounded-md border border-border px-3 py-1.5 text-[13px] text-foreground hover:bg-accent">
                        <Plus aria-hidden className="h-3.5 w-3.5" />Add repository
                      </button>
                    </div>
                  </div>
                ) : null}
              </section>
            ) : null}
          </div>
          <div className="min-w-0 space-y-6">
            <TicketConversationsPanel issueId={issueId} members={members} />
            <FactsPanel
              rows={[
                { label: `${tracker === 'the tracker' ? 'Tracker' : tracker} status`, value: trackerStatus ?? 'Unknown' },
                { label: 'Assignee', value: issue?.assignee?.name ?? 'Unassigned' },
                { label: 'Home project', value: <span className="font-mono-ui">{homeKey ?? 'Unknown'}</span> },
                { label: 'Projects', value: <span className="font-mono-ui">{Math.max(members.length, 1)}</span> },
                { label: 'Cost so far', testId: 'ticket-workspace-cost', value: <span className="font-mono-ui tabular-nums text-signal-cost-foreground">{cost === null ? '—' : formatCost(cost)}</span> },
              ]}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
