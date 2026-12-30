/**
 * PAN-6944 · the issue's member repositories and the **Add repository** picker.
 *
 * `GET /api/issues/:id/members` lists the registered projects an issue spans.
 * The Add repository control shows for every issue with a home project.
 *
 * The picker lists the registered projects the caller can see, minus the home
 * and the existing members. Each selected key gets its own dry-run POST, so
 * the operator sees each previewed branch and target before anything is
 * written. Confirm sends one attach POST with every selected key; the member
 * list then refreshes through query invalidation.
 */
import { useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus } from 'lucide-react';

import { fetchRegisteredProjects } from '../CommandDeck/UnknownProjectState';

export interface IssueMemberRow {
  key: string;
  isHome: boolean;
  branch: string;
  defaultBranch: string;
  targetBranch: string;
  state: string;
  /** The member's worktree path on this machine (the home workspace for the home member). */
  path?: string;
}

export interface IssueMembersResponse {
  issueId: string;
  home: string | null;
  members?: IssueMemberRow[];
}

interface PreviewMember {
  key: string;
  branch: string;
  defaultBranch: string | null;
  targetBranch: string | null;
  note?: string;
}

export const issueMembersQueryKey = (issueId: string) => ['issue-members', issueId] as const;

async function postMembers(issueId: string, projects: string[], dryRun: boolean): Promise<{ members?: PreviewMember[] }> {
  const res = await fetch(`/api/issues/${encodeURIComponent(issueId)}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projects, intent: 'attach', dryRun }),
  });
  const data = await res.json().catch(() => ({})) as { error?: string; members?: PreviewMember[] };
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

/** The server's release-evidence cache TTL (`MEMBERS_STATUS_POLL_MS`): release waits and PR states refresh on this cadence. */
const MEMBERS_STATUS_POLL_MS = 60_000;

/** How long a page waits before it asks again after a first read that failed. */
export const MEMBERS_RETRY_MS = 30_000;

type MemberStatusFields = { blockers?: unknown[]; members?: Array<{ blockers?: unknown[]; pr?: { state?: string } | null }> };

/** Poll while anything can still change without a push: a blocker, or a member PR that is open or unread. */
export function membersStatusPollInterval(data: IssueMembersResponse | null | undefined): number | false {
  const status = data as unknown as MemberStatusFields | null | undefined;
  // PAN-6979: a one-member record (a home whose other members are not attached yet) still polls its open PR.
  if (!status?.members || status.members.length === 0) return false;
  const waiting = (status.blockers?.length ?? 0) > 0
    || status.members.some((member) => (member.blockers?.length ?? 0) > 0 || member.pr?.state === 'open' || member.pr?.state === 'unknown');
  return waiting ? MEMBERS_STATUS_POLL_MS : false;
}

/**
 * Null: the server cannot read the membership record (409). Any other failure
 * throws, so the query keeps the members it read before (PAN-8029).
 *
 * After a failed first read only the pause or a press asks again, never a part
 * of the page that mounts: React Query sets a query without data back to
 * "pending" for it, and a page that shows other parts while it waits then
 * mounts and asks without end.
 */
export function useIssueMembers(issueId: string) {
  return useQuery<IssueMembersResponse | null>({
    queryKey: issueMembersQueryKey(issueId),
    queryFn: async () => {
      const res = await fetch(`/api/issues/${encodeURIComponent(issueId)}/members`);
      if (res.status === 409) return null;
      if (!res.ok) throw new Error(`Could not read the repositories of ${issueId} (HTTP ${res.status})`);
      return res.json() as Promise<IssueMembersResponse>;
    },
    retry: false,
    retryOnMount: false,
    refetchInterval: (query) => query.state.data === undefined && query.state.errorUpdateCount > 0
      ? MEMBERS_RETRY_MS
      : membersStatusPollInterval(query.state.data),
  });
}

function MemberList({ members }: { members: IssueMemberRow[] }) {
  return (
    <ul data-testid="issue-member-list" className="space-y-[2px]">
      {members.map((member) => (
        <li key={member.key} data-testid={`issue-member-${member.key}`} className="flex items-center gap-[8px] text-[11px] leading-[18px] text-muted-foreground">
          <span className="font-mono text-foreground">{member.key}</span>
          {member.isHome ? <span>home</span> : null}
          <span className="min-w-0 truncate font-mono" title={`${member.branch} → ${member.targetBranch}`}>
            {member.branch} → {member.targetBranch}
          </span>
          <span className="ml-auto shrink-0">{member.state}</span>
        </li>
      ))}
    </ul>
  );
}

function previewText(member: PreviewMember | undefined): string {
  if (!member) return 'No preview returned';
  const from = member.defaultBranch ? `from ${member.defaultBranch}` : (member.note ?? 'default branch unknown');
  const target = member.targetBranch ? ` · target ${member.targetBranch}` : '';
  return `${member.branch} ${from}${target}`;
}

function Picker({ issueId, candidates, onDone }: { issueId: string; candidates: string[]; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const [attaching, setAttaching] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);

  const previews = useQueries({
    queries: selected.map((key) => ({
      queryKey: ['issue-members-preview', issueId, key] as const,
      queryFn: () => postMembers(issueId, [key], true),
      retry: false,
      staleTime: Infinity,
      gcTime: 0,
    })),
  });

  const toggle = (key: string) => {
    setAttachError(null);
    setSelected((current) => (current.includes(key) ? current.filter((entry) => entry !== key) : [...current, key]));
  };

  const allReady = selected.length > 0 && previews.every((preview) => preview.isSuccess);

  const confirm = async () => {
    setAttaching(true);
    setAttachError(null);
    // No try/finally: the React Compiler skips a component that has one.
    const failure = await postMembers(issueId, selected, false).then(() => null, (err: unknown) => err);
    setAttaching(false);
    void queryClient.invalidateQueries({ queryKey: issueMembersQueryKey(issueId) });
    if (failure === null) {
      toast.success(`Attached ${selected.join(', ')}`);
      onDone();
    } else {
      setAttachError(failure instanceof Error ? failure.message : 'Attach failed');
    }
  };

  if (candidates.length === 0) {
    return <div className="mt-[6px] text-[11px] text-muted-foreground">No other registered project can be added.</div>;
  }

  return (
    <div data-testid="add-member-picker" className="mt-[6px] space-y-[6px] rounded-[var(--radius-sm)] border border-border p-[8px]">
      <fieldset>
        <legend className="mb-[4px] text-[11px] text-muted-foreground">Projects to add</legend>
        {candidates.map((key) => {
          const index = selected.indexOf(key);
          const preview = index >= 0 ? previews[index] : undefined;
          return (
            <div key={key} className="py-[2px]">
              <label className="flex cursor-pointer items-center gap-[6px] text-[12px] text-foreground">
                <input type="checkbox" checked={index >= 0} onChange={() => toggle(key)} />
                <span className="font-mono">{key}</span>
              </label>
              {preview ? (
                <div data-testid={`add-member-preview-${key}`} className="ml-[20px] font-mono text-[11px] text-muted-foreground">
                  {preview.isPending ? 'Checking…' : null}
                  {preview.isError ? <span className="text-destructive">Cannot add: {preview.error.message}</span> : null}
                  {preview.isSuccess ? previewText(preview.data.members?.find((member) => member.key === key)) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </fieldset>
      {attachError ? <div role="alert" className="text-[11px] text-destructive">Attach failed: {attachError}</div> : null}
      <div className="flex justify-end gap-[6px]">
        <button type="button" onClick={onDone} className="rounded-[var(--radius-sm)] border border-border px-[10px] py-[4px] text-[12px] text-muted-foreground hover:text-foreground">
          Cancel
        </button>
        <button
          type="button"
          disabled={!allReady || attaching}
          onClick={() => void confirm()}
          className="rounded-[var(--radius-sm)] border border-border px-[10px] py-[4px] text-[12px] font-medium text-primary disabled:cursor-not-allowed disabled:text-muted-foreground"
        >
          {attaching ? 'Attaching…' : selected.length > 1 ? `Confirm ${selected.length} repositories` : 'Confirm'}
        </button>
      </div>
    </div>
  );
}

export function AddMemberRepository({ issueId }: { issueId: string }) {
  const { data } = useIssueMembers(issueId);
  const [open, setOpen] = useState(false);
  const enabled = data != null && data.home !== null;
  const { data: projects = [], isPending: projectsPending } = useQuery({
    queryKey: ['registered-projects'],
    queryFn: fetchRegisteredProjects,
    enabled: enabled && open,
    staleTime: 60_000,
  });

  const members = Array.isArray(data?.members) ? data.members : [];
  if (!enabled && members.length === 0) return null;

  const taken = new Set([data?.home, ...members.map((member) => member.key)]);
  const candidates = projects.map((project) => project.key).filter((key) => !taken.has(key));

  return (
    <div data-testid="issue-members" className="mt-[8px] border-t border-border pt-[8px]">
      <div className="mb-[4px] text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground">Repositories</div>
      {members.length > 0 ? <MemberList members={members} /> : null}
      {enabled && !open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="mt-[6px] inline-flex items-center gap-[4px] rounded-[var(--radius-sm)] border border-dashed border-border px-[10px] py-[4px] text-[12px] text-muted-foreground hover:text-foreground"
        >
          <Plus aria-hidden className="h-3 w-3" />Add repository
        </button>
      ) : null}
      {enabled && open && projectsPending ? <div className="mt-[6px] text-[11px] text-muted-foreground">Loading projects…</div> : null}
      {enabled && open && !projectsPending ? <Picker issueId={issueId} candidates={candidates} onDone={() => setOpen(false)} /> : null}
    </div>
  );
}

/**
 * PAN-6979: the same picker as an inline panel, for the ticket workspace
 * page's "Add repository" chip. `onDone` closes the panel after Cancel or a
 * confirmed attach.
 */
export function AddRepositoryPanel({ issueId, onDone }: { issueId: string; onDone: () => void }) {
  const { data } = useIssueMembers(issueId);
  const { data: projects = [], isPending } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000 });
  const members = Array.isArray(data?.members) ? data.members : [];
  const taken = new Set([data?.home, ...members.map((member) => member.key)]);
  const candidates = projects.map((project) => project.key).filter((key) => !taken.has(key));
  if (isPending) return <div className="text-[12px] text-muted-foreground">Loading projects…</div>;
  return <Picker issueId={issueId} candidates={candidates} onDone={onDone} />;
}
