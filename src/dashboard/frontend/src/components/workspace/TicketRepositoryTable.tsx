/**
 * PAN-6979 · the repository table of an issue's tab Repositories (approved design, item 4
 * and 5): one row per member repository, the home first — repository and
 * branch → target, pull request, checks, review, merge, and a row action.
 * A row opens to its changed files and a file to its inline diff, through
 * `MemberDiff` (shared with the issue page's Changes view, so the diff reads
 * only the members response's repo path). "Full review" opens the branch
 * review view. A member adopted from an existing PR says so in its foot line.
 *
 * Color restraint: a row carries at most one colored signal — red or blue
 * for failing or running checks, amber for "Ready to merge", emerald for
 * "Merged" — and every color sits beside text that says the same thing.
 * When the table is 640px wide or more the rows form a table; narrower, each
 * row is a labelled card (a container query, so an open side panel counts).
 *
 * Under an open pull request stands what it waits for in an epic (PAN-7139). It
 * is a note: the Merge link stays, and it is changed on the epic's page.
 */
import { useState, type ReactNode } from 'react';
import { branchReviewPath } from '@overdeck/contracts';
import { Check, ChevronDown, ChevronRight, ExternalLink, GitPullRequest, Hourglass } from 'lucide-react';

import { cn } from '../../lib/utils';
import { prKey, shortPr, type EpicKeyedWait } from '../epics/epicModel';
import { waitStatusText } from '../epics/epicText';
import { navigateToEpic } from '../epics/openEpic';
import { MemberDiff, type MemberChangesRow } from '../issue-detail/MemberChanges';
import { SIGNAL_DOT_CLASSES } from '../frame/ticketWorkspaces';
import { CHECKS_TEXT, CHECKS_TONE, forgeName, memberMergeState, mergeabilityText, reviewText } from './ticketWorkspaceText';

const GRID = '@[640px]:grid @[640px]:grid-cols-[minmax(0,2.2fr)_minmax(0,0.9fr)_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.3fr)_auto] @[640px]:items-center @[640px]:gap-x-3';

function Cell({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <div data-testid={testId} className="flex min-w-0 items-baseline gap-2 py-[2px] @[640px]:block @[640px]:py-0">
      <span className="w-[96px] shrink-0 text-[11px] text-muted-foreground @[640px]:hidden">{label}</span>
      <span className="min-w-0">{children}</span>
    </div>
  );
}

function ChecksCell({ member }: { member: MemberChangesRow }) {
  const pr = member.pr;
  if (!pr) return <span className="text-muted-foreground">No checks yet</span>;
  if (pr.checks === 'passing') {
    return <span className="inline-flex items-center gap-[6px] text-foreground"><Check aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />{CHECKS_TEXT.passing}</span>;
  }
  return (
    <span className="inline-flex items-center gap-[6px] text-foreground">
      <span aria-hidden className={cn('inline-block h-[6px] w-[6px] shrink-0 rounded-full', SIGNAL_DOT_CLASSES[CHECKS_TONE[pr.checks]])} />
      {CHECKS_TEXT[pr.checks]}
    </span>
  );
}

function MergeCell({ member }: { member: MemberChangesRow }) {
  const state = memberMergeState(member);
  const tone = state.kind === 'merged' ? 'text-success-foreground' : state.kind === 'ready' ? 'text-warning-foreground' : state.kind === 'failed' ? 'text-destructive-foreground' : 'text-foreground';
  const showMergeability = member.pr && state.kind !== 'merged' && state.kind !== 'closed';
  return (
    <span className="flex flex-col">
      <span className={tone}>{state.text}</span>
      {showMergeability ? <span className="text-[11px] text-muted-foreground">{mergeabilityText(member.pr!.mergeable)}</span> : null}
    </span>
  );
}

function WaitLine({ wait }: { wait: EpicKeyedWait }) {
  const Icon = wait.done ? Check : Hourglass;
  return (
    <p data-testid={`ticket-repo-wait-${wait.id}`} className="mt-1.5 flex items-start gap-[6px] text-[12px] text-muted-foreground">
      <Icon aria-hidden className="mt-[3px] h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {wait.done ? 'Waited' : 'Waits'} for{' '}
        <a href={wait.pullRequest.url} target="_blank" rel="noopener noreferrer" title={wait.pullRequest.repository} className="font-mono-ui text-foreground hover:underline">{shortPr(wait.pullRequest)}</a>
        {' '}to be {wait.until}. {waitStatusText(wait)} Change it on{' '}
        <button type="button" onClick={() => navigateToEpic(wait.epicKey)} className="font-mono-ui text-foreground hover:underline">{wait.epicKey}</button>.
      </span>
    </p>
  );
}

function RepositoryRow({ member, waits }: { member: MemberChangesRow; waits: readonly EpicKeyedWait[] }) {
  const [open, setOpen] = useState(false);
  const pr = member.pr ?? null;
  const prUrl = pr?.url ?? member.prUrl ?? null;
  const state = memberMergeState(member);
  const ownWaits = prUrl && state.kind !== 'merged' && state.kind !== 'closed' ? waits.filter((wait) => prKey(wait.waitingUrl) === prKey(prUrl)) : [];
  const comparison = member.comparison;
  const reviewLink = member.repo
    ? branchReviewPath({ project: member.key, repo: member.repo, base: `origin/${member.targetBranch}`, head: member.branch, mode: 'three-dot' })
    : null;
  const filesText = comparison
    ? comparison.files === 0 ? 'No changes yet' : `${comparison.files} ${comparison.files === 1 ? 'file' : 'files'} changed`
    : 'No changes to show';

  return (
    <li data-testid={`ticket-repo-row-${member.key}`} className="border-t border-border px-4 py-3 first:border-t-0">
      <div className={cn('text-[13px]', GRID)}>
        <div className="min-w-0 pb-1 @[640px]:pb-0">
          <div className="flex items-baseline gap-2">
            <span className="truncate font-mono-ui text-[13px] text-foreground">{member.key}</span>
            {member.isHome ? <span className="text-[11px] text-muted-foreground">home</span> : null}
          </div>
          <div className="truncate font-mono-ui text-[11px] text-muted-foreground" title={`${member.branch} → ${member.targetBranch}`}>
            {member.branch} → {member.targetBranch}
          </div>
        </div>
        <Cell label="Pull request">
          {prUrl ? (
            <a href={prUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-[4px] text-foreground hover:underline" aria-label={`${member.key} pull request ${pr?.number ? `#${pr.number}` : ''}`.trim()}>
              <GitPullRequest aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
              <span className="font-mono-ui">{pr?.number ? `#${pr.number}` : 'PR'}</span>
              <ExternalLink aria-hidden className="h-3 w-3 text-muted-foreground" />
            </a>
          ) : <span className="text-muted-foreground">No PR</span>}
        </Cell>
        <Cell label="Checks" testId={`ticket-repo-checks-${member.key}`}><ChecksCell member={member} /></Cell>
        <Cell label="Review" testId={`ticket-repo-review-${member.key}`}><span className="text-foreground">{reviewText(pr)}</span></Cell>
        <Cell label="Merge" testId={`ticket-repo-merge-${member.key}`}><MergeCell member={member} /></Cell>
        <div className="pt-1 @[640px]:pt-0 @[640px]:text-right">
          {state.kind === 'ready' && pr ? (
            <a href={pr.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-[4px] rounded-md border border-border px-2 py-1 text-[12px] text-foreground hover:bg-accent">
              Merge on {forgeName(pr.url)}<ExternalLink aria-hidden className="h-3 w-3" />
            </a>
          ) : null}
        </div>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-muted-foreground">
        {!comparison && prUrl ? (
          // No comparison (an ordinary ticket's own row): the forge's PR page shows the changes.
          <a href={prUrl} target="_blank" rel="noopener noreferrer" data-testid={`ticket-repo-changes-${member.key}`} className="inline-flex items-center gap-[4px] text-foreground hover:underline">
            Changes on {forgeName(prUrl)}<ExternalLink aria-hidden className="h-3 w-3 text-muted-foreground" />
          </a>
        ) : (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          disabled={!comparison || comparison.files === 0}
          className="inline-flex items-center gap-[4px] text-foreground hover:underline disabled:cursor-default disabled:text-muted-foreground disabled:no-underline"
        >
          {comparison && comparison.files > 0 ? (open ? <ChevronDown aria-hidden className="h-3 w-3" /> : <ChevronRight aria-hidden className="h-3 w-3" />) : null}
          {filesText}
        </button>
        )}
        {comparison && comparison.files > 0 ? <span className="font-mono-ui">+{comparison.additions} −{comparison.deletions}</span> : null}
        {reviewLink && comparison && comparison.files > 0 ? (
          <a href={reviewLink} target="_blank" rel="noopener noreferrer" className="hover:text-foreground hover:underline">Full review</a>
        ) : null}
        {member.adopted ? <span className="@[640px]:ml-auto">Gathered from an existing PR · branch kept as is</span> : null}
      </div>
      {ownWaits.map((wait) => <WaitLine key={wait.id} wait={wait} />)}
      {open && member.repo ? <div className="mt-2 min-w-0"><MemberDiff member={member} repo={member.repo} /></div> : null}
    </li>
  );
}

export function TicketRepositoryTable({ members, waits = [] }: { members: readonly MemberChangesRow[]; waits?: readonly EpicKeyedWait[] }) {
  return (
    <div data-testid="ticket-repo-table" className="@container overflow-hidden rounded-md border border-border bg-card">
      <div className={cn('hidden border-b border-border px-4 py-2 text-[12px] text-muted-foreground', GRID)}>
        <span>Repository and branch</span>
        <span>Pull request</span>
        <span>Checks</span>
        <span>Review</span>
        <span>Merge</span>
        <span aria-hidden />
      </div>
      <ul>
        {members.map((member) => <RepositoryRow key={member.key} member={member} waits={waits} />)}
      </ul>
    </div>
  );
}
