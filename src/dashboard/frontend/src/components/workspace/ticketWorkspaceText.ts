/**
 * PAN-6979 · the words the tab Repositories of an issue puts beside every member
 * PR's state: checks, review, mergeability and the merge column, plus the
 * merge-status panel's attention rows. Pure, so tests pin each mapping.
 * Every colored dot in the tab has one of these texts next to it.
 */
import type { IssueSource } from '../../types';
import type { MemberBlocker, MemberChangesRow, MemberPr } from '../issue-detail/MemberChanges';
import type { TicketSignalTone } from '../frame/ticketWorkspaces';

const TRACKER_NAMES: Record<IssueSource, string> = { linear: 'Linear', github: 'GitHub', gitlab: 'GitLab', jira: 'Jira', rally: 'Rally' };

export function trackerName(source: IssueSource | undefined): string {
  return source ? TRACKER_NAMES[source] : 'the tracker';
}

/**
 * PAN-6979: the trackers with their own workflow. A ticket gathered from
 * existing PRs on one of them keeps the status that workflow gives it:
 * Overdeck never moves or closes it (the server's `trackerOwnsTicketStatus`).
 */
const WORKFLOW_TRACKERS: ReadonlySet<IssueSource> = new Set(['jira', 'linear', 'rally']);

export function trackerOwnsStatus(source: IssueSource | undefined, members: readonly Pick<MemberChangesRow, 'adopted'>[]): boolean {
  return source !== undefined && WORKFLOW_TRACKERS.has(source) && members.some((member) => member.adopted === true);
}

/**
 * The line under the merge meter: what happens to the ticket when its PRs
 * merge. A gathered ticket (every member adopted) closes through close-out once
 * every PR is merged, and the text says that Overdeck checked none of them. The
 * automatic close-out covers GitHub issues only (PAN-7123).
 */
export function mergeFootnote({ issueId, tracker, allMerged, ownsStatus, gathered = false }: { issueId: string; tracker: string; allMerged: boolean; ownsStatus: boolean; gathered?: boolean }): string {
  if (ownsStatus) {
    return allMerged
      ? `Overdeck does not close ${issueId}: ${tracker}'s own workflow moves it.`
      : `Each PR merges on its own. Overdeck leaves ${issueId}'s status to ${tracker}'s own workflow.`;
  }
  if (gathered) {
    const automatic = tracker === 'GitHub';
    return allMerged
      ? `${issueId} is merged, verifying on main. Your team merged these PRs, and Overdeck ran no review or tests on them. ${automatic ? `Overdeck closes ${issueId} in GitHub after its close-out checks.` : `Close it with pan close ${issueId}.`}`
      : `Each PR merges on its own. When the last one merges, ${issueId} moves to merged, verifying on main, and ${automatic ? 'Overdeck closes it after its close-out checks' : `you close it with pan close ${issueId}`}.`;
  }
  return allMerged
    ? 'This workspace moved to Finished.'
    : `Each PR merges on its own. Overdeck closes ${issueId} in ${tracker} when the last one merges.`;
}

export function forgeName(prUrl: string): string {
  if (/gitlab/i.test(prUrl)) return 'GitLab';
  if (/github\.com/i.test(prUrl)) return 'GitHub';
  return 'the forge';
}

/** The forge page listing the PR's checks. */
export function checksUrl(prUrl: string): string {
  if (/github\.com/i.test(prUrl)) return `${prUrl.replace(/\/+$/, '')}/checks`;
  if (/gitlab/i.test(prUrl)) return `${prUrl.replace(/\/+$/, '')}/pipelines`;
  return prUrl;
}

export const CHECKS_TEXT: Record<MemberPr['checks'], string> = {
  passing: 'Checks passing',
  failing: 'Checks failing',
  pending: 'Checks running',
  unknown: 'Checks unknown',
};

export const CHECKS_TONE: Record<MemberPr['checks'], TicketSignalTone> = {
  passing: 'success',
  failing: 'destructive',
  pending: 'info',
  unknown: 'muted',
};

export const REVIEW_TEXT: Record<NonNullable<MemberPr['review']>, string> = {
  approved: 'Approved',
  'changes-requested': 'Changes requested',
  'review-requested': 'Needs review',
  commented: 'Commented',
  none: 'No review yet',
  unknown: 'Review unknown',
};

export function reviewText(pr: MemberPr | null | undefined): string {
  if (!pr) return 'No PR';
  return REVIEW_TEXT[pr.review ?? 'unknown'];
}

export function mergeabilityText(mergeable: boolean | null | undefined): string {
  if (mergeable === true) return 'Mergeable';
  if (mergeable === false) return 'Not mergeable';
  return 'Mergeability unknown';
}

export type MemberMergeKind = 'merged' | 'failed' | 'ready' | 'blocked' | 'open' | 'closed' | 'no-pr';

export interface MemberMergeState {
  kind: MemberMergeKind;
  text: string;
}

/** True when the member PR is open, approved, mergeable and every check passes. */
export function isReadyToMerge(member: MemberChangesRow): boolean {
  const pr = member.pr;
  return !!pr && pr.state === 'open' && pr.isDraft !== true && member.merge !== 'merged' && pr.review === 'approved' && pr.mergeable === true && pr.checks === 'passing';
}

export function memberMergeState(member: MemberChangesRow): MemberMergeState {
  const pr = member.pr;
  if (member.merge === 'merged' || pr?.state === 'merged') return { kind: 'merged', text: 'Merged' };
  if (member.merge === 'failed') return { kind: 'failed', text: 'Merge failed' };
  if (!pr && !member.prUrl) return { kind: 'no-pr', text: 'No PR yet' };
  if (pr?.state === 'closed') return { kind: 'closed', text: 'PR closed' };
  if (isReadyToMerge(member)) return { kind: 'ready', text: 'Ready to merge' };
  if (pr?.checks === 'failing') return { kind: 'blocked', text: 'Blocked by checks' };
  if (pr?.isDraft) return { kind: 'open', text: 'Draft' };
  return { kind: 'open', text: 'Not merged' };
}

export interface AttentionRow {
  key: string;
  tone: TicketSignalTone;
  /** Bold lead, e.g. "web #12 can merge now." */
  lead: string;
  text: string;
  action?: { label: string; href: string; primary: boolean };
}

const BLOCKER_TONE: Record<MemberBlocker['kind'], TicketSignalTone> = {
  'pr-checks': 'destructive',
  'merge-failed': 'destructive',
  'release-read-error': 'destructive',
  'release-refused': 'destructive',
  'pr-missing': 'warning',
  'release-wait': 'muted',
  'member-preparing': 'muted',
};

function prName(member: MemberChangesRow): string {
  return member.pr?.number ? `${member.key} #${member.pr.number}` : member.key;
}

/**
 * The merge-status panel's rows: every member blocker (failing checks carry
 * "View checks"), then every member PR that can merge now (the first carries
 * the panel's one primary action, "Merge on <forge>"), then the issue's own
 * blockers. Merged members need no row.
 */
export function attentionRows(members: readonly MemberChangesRow[], issueBlockers: readonly MemberBlocker[]): AttentionRow[] {
  const rows: AttentionRow[] = [];
  for (const member of members) {
    for (const blocker of member.blockers ?? []) {
      const url = member.pr?.url;
      const action = blocker.kind === 'pr-checks' && url
        ? { label: 'View checks', href: checksUrl(url), primary: false }
        : blocker.kind === 'merge-failed' && url ? { label: 'Open PR', href: url, primary: false } : undefined;
      rows.push({
        key: `${member.key}:${blocker.kind}:${blocker.message}`,
        tone: BLOCKER_TONE[blocker.kind],
        lead: blocker.kind === 'pr-checks' || blocker.kind === 'merge-failed' ? `${prName(member)} cannot merge.` : `${member.key}:`,
        text: blocker.message,
        ...(action ? { action } : {}),
      });
    }
  }
  let primaryGiven = false;
  for (const member of members) {
    if (!isReadyToMerge(member)) continue;
    const url = member.pr!.url;
    rows.push({
      key: `${member.key}:ready`,
      tone: 'warning',
      lead: `${prName(member)} can merge now.`,
      text: 'It is approved and every check passes.',
      action: { label: `Merge on ${forgeName(url)}`, href: url, primary: !primaryGiven },
    });
    primaryGiven = true;
  }
  for (const blocker of issueBlockers) {
    rows.push({ key: `issue:${blocker.kind}:${blocker.message}`, tone: BLOCKER_TONE[blocker.kind], lead: '', text: blocker.message });
  }
  return rows;
}

/** The derived-state PR fields `homeOnlyMembers` reads (`DerivedPrState` in @overdeck/contracts). */
export interface HomePrFacts {
  url: string;
  number: number;
  reviewState: NonNullable<MemberPr['review']>;
  checks: 'green' | 'red' | 'pending' | 'unknown';
  mergeable: boolean | null;
  merged?: boolean;
}

const DERIVED_CHECKS: Record<HomePrFacts['checks'], MemberPr['checks']> = { green: 'passing', red: 'failing', pending: 'pending', unknown: 'unknown' };

/**
 * The one row of an ordinary (single-repo) ticket. Its issue has no
 * membership record, so `GET /api/issues/:id/members` lists no member; the
 * row comes from the workspace (branch, target, path) and the issue's
 * derived PR. It carries no `repo` and no comparison, because only the
 * members response may name a checkout for the diff route, so the row links
 * to the PR's changes instead. Its blocker mirrors the members route: failing
 * checks.
 */
export function homeOnlyMembers(input: {
  home: string | null;
  branch: string;
  targetBranch: string;
  path?: string;
  pr?: HomePrFacts | null;
}): MemberChangesRow[] {
  if (!input.home) return [];
  const pr = input.pr ?? null;
  const row: MemberChangesRow = {
    key: input.home,
    isHome: true,
    branch: input.branch,
    defaultBranch: input.targetBranch,
    targetBranch: input.targetBranch,
    state: 'ready',
    ...(input.path ? { path: input.path } : {}),
    pr: pr ? {
      url: pr.url,
      number: String(pr.number),
      state: pr.merged ? 'merged' : 'open',
      checks: DERIVED_CHECKS[pr.checks],
      review: pr.reviewState,
      mergeable: pr.mergeable,
    } : null,
    blockers: pr && !pr.merged && pr.checks === 'red' ? [{ kind: 'pr-checks', message: `${input.home} PR checks are failing` }] : [],
  };
  if (pr?.merged) row.merge = 'merged';
  return [row];
}
