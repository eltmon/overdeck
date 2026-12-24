/**
 * PAN-6944 · the Changes view of an issue that spans registered projects.
 *
 * One column per member repository, the home first. Each column shows the
 * member's branch and target, its changed-file counts, an expandable diff,
 * its checks, its own pull request link, a full-review link and its merge
 * result. Above the columns the issue shows how many member PRs have merged
 * and any issue-level waits (for example a release tag).
 *
 * Data comes from `GET /api/issues/:id/members` (shared query key with the
 * Add repository control, so an attach refreshes both). The diff reads
 * `GET /api/diffs/compare` lazily, only after the operator expands a column,
 * and only with the `repo` path the members response returned for that
 * member: the UI never sends a local path of its own.
 *
 * Columns sit side by side from 1024px and stack on narrower screens. Every
 * status color sits next to text that says the same thing.
 */
import { useState, type CSSProperties, type ReactElement } from 'react';
import { useQuery } from '@tanstack/react-query';
import { branchReviewPath } from '@overdeck/contracts';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';

import { cn } from '../../lib/utils';
import { PatchFiles } from '../diff/PatchFiles';
import { useIssueMembers, type IssueMemberRow, type IssueMembersResponse } from './AddMemberRepository';

export interface MemberBlocker {
  kind: 'release-wait' | 'release-read-error' | 'release-refused' | 'pr-missing' | 'pr-checks' | 'member-preparing' | 'merge-failed';
  message: string;
}

export interface MemberComparison { base: string; head: string; files: number; additions: number; deletions: number }

export interface MemberPr {
  url: string;
  number?: string;
  state: 'open' | 'merged' | 'closed' | 'unknown';
  checks: 'passing' | 'failing' | 'pending' | 'unknown';
  /** PAN-6979: the PR's review decision; `unknown` for a merge-set-only row. */
  review?: 'approved' | 'changes-requested' | 'review-requested' | 'commented' | 'none' | 'unknown';
  /** PAN-6979: forge mergeability; null when not computed or not read. */
  mergeable?: boolean | null;
  /** PAN-6979: a draft PR is never offered for merge. */
  isDraft?: boolean;
}

export interface MemberChangesRow extends IssueMemberRow {
  /** PAN-6979: the member is an existing PR adopted on its own branch (PAN-6983). */
  adopted?: boolean;
  repo?: string;
  head?: string | null;
  prUrl?: string | null;
  comparison?: MemberComparison | null;
  pr?: MemberPr | null;
  merge?: 'merged' | 'pending' | 'failed';
  blockers?: MemberBlocker[];
}

export interface MemberChangesResponse extends IssueMembersResponse {
  members?: MemberChangesRow[];
  landedCount?: number;
  requiredCount?: number;
  /** PAN-6979: the tracker's own workflow owns this gathered ticket's status; Overdeck never moves or closes it. */
  trackerOwnsStatus?: boolean;
  blockers?: MemberBlocker[];
}

interface CompareFile { path: string; additions: number; deletions: number }
interface CompareBody { files?: CompareFile[]; diff?: string; error?: string }

/** True when the issue has more than one member repository (the home plus at least one more). */
export function useIsSpanningIssue(issueId: string): boolean {
  const { data } = useIssueMembers(issueId);
  return Array.isArray(data?.members) && data.members.length > 1;
}

function compareUrl(member: MemberChangesRow, repo: string, file?: string): string {
  const params = new URLSearchParams({
    repo,
    base: `origin/${member.targetBranch}`,
    head: member.head || member.branch,
    mode: 'three-dot',
  });
  if (file) params.set('file', file);
  return `/api/diffs/compare?${params.toString()}`;
}

async function readCompare(url: string): Promise<CompareBody> {
  const res = await fetch(url);
  const body = (await res.json().catch(() => null)) as CompareBody | null;
  if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
  return body ?? {};
}

const CHECKS_TEXT: Record<MemberPr['checks'], string> = {
  passing: 'Checks passing',
  failing: 'Checks failing',
  pending: 'Checks running',
  unknown: 'Checks unknown',
};

const CHECKS_DOT: Record<MemberPr['checks'], string> = {
  passing: 'bg-success',
  failing: 'bg-destructive',
  pending: 'bg-info',
  unknown: 'bg-muted-foreground',
};

function MergeState({ member }: { member: MemberChangesRow }) {
  const merge = member.merge ?? (member.pr?.state === 'merged' ? 'merged' : undefined);
  if (merge === 'merged') {
    return <span className="rounded-md border badge-bg-success badge-border-success px-[6px] text-[11px] text-success-foreground">Merged</span>;
  }
  if (merge === 'failed') {
    return <span className="rounded-md border badge-bg-destructive badge-border-destructive px-[6px] text-[11px] text-destructive-foreground">Merge failed</span>;
  }
  return <span className="text-[11px] text-muted-foreground">{member.pr?.state === 'closed' ? 'PR closed' : 'Not merged'}</span>;
}

function FilePatch({ member, repo, file }: { member: MemberChangesRow; repo: string; file: CompareFile }) {
  const [open, setOpen] = useState(false);
  const patch = useQuery({
    queryKey: ['issue-member-compare-file', repo, member.targetBranch, member.head || member.branch, file.path],
    queryFn: () => readCompare(compareUrl(member, repo, file.path)),
    enabled: open,
    retry: false,
    staleTime: 60_000,
  });
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="list-row flex w-full min-w-0 items-center gap-[6px] px-[4px] py-[2px] text-left text-[11px]"
      >
        {open ? <ChevronDown aria-hidden className="h-3 w-3 shrink-0" /> : <ChevronRight aria-hidden className="h-3 w-3 shrink-0" />}
        <span className="min-w-0 truncate font-mono-ui text-foreground" title={file.path}>{file.path}</span>
        <span className="ml-auto shrink-0 font-mono-ui text-muted-foreground">+{file.additions} −{file.deletions}</span>
      </button>
      {open ? (
        <div className="mt-[4px] min-w-0 overflow-x-auto">
          {patch.isPending ? <div className="text-[11px] text-muted-foreground">Loading diff…</div> : null}
          {patch.isError ? <div role="alert" className="text-[11px] text-destructive">Cannot load diff: {patch.error.message}</div> : null}
          {patch.isSuccess && patch.data.diff ? <PatchFiles patch={patch.data.diff} cacheScope={`member:${member.key}:${member.head ?? member.branch}`} /> : null}
          {patch.isSuccess && !patch.data.diff ? <div className="text-[11px] text-muted-foreground">No diff for this file.</div> : null}
        </div>
      ) : null}
    </li>
  );
}

/** The member's changed files against its target, each expandable to its diff (PAN-6979 reuses it on the ticket workspace page). */
export function MemberDiff({ member, repo }: { member: MemberChangesRow; repo: string }) {
  const list = useQuery({
    queryKey: ['issue-member-compare', repo, member.targetBranch, member.head || member.branch],
    queryFn: () => readCompare(compareUrl(member, repo)),
    retry: false,
    staleTime: 60_000,
  });
  if (list.isPending) return <div className="text-[11px] text-muted-foreground">Loading files…</div>;
  if (list.isError) return <div role="alert" className="text-[11px] text-destructive">Cannot load files: {list.error.message}</div>;
  const files = list.data.files ?? [];
  if (files.length === 0) return <div className="text-[11px] text-muted-foreground">No changed files.</div>;
  return (
    <ul data-testid={`member-diff-files-${member.key}`} className="space-y-[2px]">
      {files.map((file) => <FilePatch key={file.path} member={member} repo={repo} file={file} />)}
    </ul>
  );
}

function MemberColumn({ member }: { member: MemberChangesRow }) {
  const [open, setOpen] = useState(false);
  const prUrl = member.pr?.url ?? member.prUrl ?? null;
  const prLabel = member.pr?.number ? `PR #${member.pr.number}` : 'Pull request';
  const comparison = member.comparison;
  const diffId = `member-diff-${member.key}`;
  const reviewLink = member.repo
    ? branchReviewPath({ project: member.key, repo: member.repo, base: `origin/${member.targetBranch}`, head: member.branch, mode: 'three-dot' })
    : null;

  return (
    <section
      data-testid={`member-column-${member.key}`}
      aria-label={`${member.key} changes`}
      className="min-w-0 rounded-[var(--radius-sm)] border border-border bg-card p-[10px]"
    >
      <header className="flex items-center gap-[8px]">
        <h3 className="min-w-0 truncate font-mono-ui text-[13px] font-medium text-foreground">{member.key}</h3>
        {member.isHome ? <span className="text-[11px] text-muted-foreground">home</span> : null}
        <span className="ml-auto shrink-0"><MergeState member={member} /></span>
      </header>

      <div className="mt-[4px] min-w-0 truncate font-mono-ui text-[11px] text-muted-foreground" title={`${member.branch} → ${member.targetBranch}`}>
        {member.branch} → {member.targetBranch}
      </div>

      <div data-testid={`member-counts-${member.key}`} className="mt-[6px] text-[12px] text-muted-foreground">
        {comparison
          ? <><span className="text-foreground">{comparison.files} {comparison.files === 1 ? 'file' : 'files'}</span>{' · '}<span className="font-mono-ui">+{comparison.additions} −{comparison.deletions}</span></>
          : 'Changes unavailable'}
      </div>

      <div className="mt-[4px] flex items-center gap-[6px] text-[12px] text-muted-foreground">
        {member.pr ? (
          <>
            <span aria-hidden className={cn('inline-block h-[6px] w-[6px] rounded-full', CHECKS_DOT[member.pr.checks])} />
            <span>{CHECKS_TEXT[member.pr.checks]}</span>
          </>
        ) : <span>No checks yet</span>}
      </div>

      <div className="mt-[6px] flex flex-wrap items-center gap-x-[12px] gap-y-[4px] text-[12px]">
        {prUrl ? (
          <a href={prUrl} target="_blank" rel="noopener noreferrer" aria-label={`${member.key} ${prLabel}`} className="inline-flex items-center gap-[4px] text-foreground hover:underline">
            {prLabel}<ExternalLink aria-hidden className="h-3 w-3" />
          </a>
        ) : <span className="text-muted-foreground">No pull request yet</span>}
        {reviewLink ? (
          <a href={reviewLink} target="_blank" rel="noopener noreferrer" aria-label={`${member.key} full review`} className="text-muted-foreground hover:text-foreground hover:underline">
            Full review
          </a>
        ) : null}
      </div>

      {member.blockers && member.blockers.length > 0 ? (
        <ul className="mt-[6px] space-y-[2px] text-[12px] text-muted-foreground">
          {member.blockers.map((blocker) => <li key={`${blocker.kind}:${blocker.message}`}>{blocker.message}</li>)}
        </ul>
      ) : null}

      <div className="mt-[8px] border-t border-border pt-[6px]">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={diffId}
          onClick={() => setOpen((value) => !value)}
          className="inline-flex items-center gap-[4px] text-[12px] text-muted-foreground hover:text-foreground"
        >
          {open ? <ChevronDown aria-hidden className="h-3 w-3" /> : <ChevronRight aria-hidden className="h-3 w-3" />}
          {open ? 'Hide diff' : 'Show diff'}
        </button>
        {open ? (
          <div id={diffId} className="mt-[6px] min-w-0">
            {member.repo ? <MemberDiff member={member} repo={member.repo} /> : <div className="text-[11px] text-muted-foreground">Diff unavailable for this repository.</div>}
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function MemberChanges({ issueId }: { issueId: string }): ReactElement {
  const { data, isPending } = useIssueMembers(issueId);
  const response = data as MemberChangesResponse | null | undefined;
  const members = [...(response?.members ?? [])].sort((a, b) => Number(b.isHome) - Number(a.isHome));

  if (isPending) return <div data-testid="member-changes" className="text-[12px] text-muted-foreground">Loading repositories…</div>;
  if (members.length === 0) return <div data-testid="member-changes" className="text-[12px] text-muted-foreground">No member repositories.</div>;

  const required = response?.requiredCount ?? members.length;
  const landed = response?.landedCount ?? members.filter((member) => member.merge === 'merged').length;
  const blockers = response?.blockers ?? [];

  return (
    <div data-testid="member-changes" className="space-y-[10px]">
      <div data-testid="member-changes-summary" className="flex flex-wrap items-baseline gap-x-[12px] gap-y-[2px] text-[12px]">
        <span data-testid="member-changes-landed" className="text-foreground">{landed} of {required} PRs merged</span>
        {blockers.map((blocker) => (
          <span key={`${blocker.kind}:${blocker.message}`} className="text-muted-foreground">{blocker.message}</span>
        ))}
      </div>
      <div
        className="grid grid-cols-1 gap-[10px] lg:grid-cols-[repeat(var(--member-cols),minmax(0,1fr))]"
        style={{ '--member-cols': String(members.length) } as CSSProperties}
      >
        {members.map((member) => <MemberColumn key={member.key} member={member} />)}
      </div>
    </div>
  );
}
