/**
 * PAN-6979 · "Gather PRs by key": the issue view's inline gather panel
 * (approved design, item 9), on PAN-6984's search and PAN-6983's adopt door.
 *
 * 1. The key (the ticket's own by default) goes to `GET /api/tickets/:key/work`,
 *    which searches every registered project's forge at once; until it
 *    answers the panel says "Searching N projects…" (PAN-6984 sends no
 *    progress events, so no progress bar).
 * 2. The results list each project's candidate PRs (number, title, state,
 *    head branch and what matched), its branches without a PR and its search
 *    error. A PR already in this workspace shows checked and disabled.
 *    Nothing is preselected, and each project allows one pick.
 * 3. Attach sends `POST /api/issues/:id/members` with `intent: 'adopt'`,
 *    the picks and `dryRun: true`, and shows the returned plan. Only the
 *    second confirmation sends it for real. A refusal shows the server's
 *    message as it came. Success closes the panel and refreshes the members.
 *
 * Gathered PRs keep their own branch: Overdeck does not rebase or force-push them.
 */
import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Search, X } from 'lucide-react';
import { toast } from 'sonner';

import { cn } from '../../lib/utils';
import { fetchRegisteredProjects } from '../CommandDeck/UnknownProjectState';
import { issueMembersQueryKey } from '../issue-detail/AddMemberRepository';
import type { MemberChangesRow } from '../issue-detail/MemberChanges';

/** `GET /api/tickets/:key/work` (src/lib/tickets/ticket-work-search.ts `TicketWorkResult`). */
export interface TicketPrMatch {
  number: number;
  url: string;
  title: string;
  state: 'open' | 'merged' | 'closed';
  headRef: string;
  baseRef: string;
  matchedBy: Array<'branch' | 'title' | 'body' | 'commit'>;
}

export interface TicketSourceWork {
  projectKey: string;
  repoKey: string;
  forge: 'github' | 'gitlab';
  repository: string;
  prs: TicketPrMatch[];
  branchesWithoutPr: string[];
  truncated: boolean;
  error?: string;
}

export interface TicketWorkResult {
  key: string;
  home: { projectKey: string } | { error: string };
  projects: TicketSourceWork[];
}

interface AdoptPlanMember {
  key: string;
  branch: string;
  targetBranch: string;
  pr: { number: number; url: string; state: string };
  state: 'adopted' | 'already-adopted' | 'planned';
}

interface AdoptResult {
  members: AdoptPlanMember[];
}

const MATCH_WORDS: Record<TicketPrMatch['matchedBy'][number], string> = {
  branch: 'branch name',
  title: 'PR title',
  body: 'PR body',
  commit: 'commit message',
};

export function matchedText(matchedBy: TicketPrMatch['matchedBy']): string {
  return `Matched on ${matchedBy.map((field) => MATCH_WORDS[field]).join(', ')}`;
}

async function readJson<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(body?.error ?? `Request failed (${res.status})`);
  return body as T;
}

async function searchTicket(key: string): Promise<TicketWorkResult> {
  return readJson<TicketWorkResult>(await fetch(`/api/tickets/${encodeURIComponent(key)}/work`));
}

async function postAdopt(issueId: string, picks: Array<{ project: string; pr: number }>, dryRun: boolean): Promise<AdoptResult> {
  return readJson<AdoptResult>(await fetch(`/api/issues/${encodeURIComponent(issueId)}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ intent: 'adopt', picks, dryRun }),
  }));
}

/** True when the member for `projectKey` already tracks PR `number`. */
function alreadyMember(members: readonly MemberChangesRow[], projectKey: string, number: number): boolean {
  const member = members.find((entry) => entry.key === projectKey);
  return !!member && String(member.pr?.number ?? '') === String(number);
}

export interface GatherTicketWorkProps {
  issueId: string;
  members: readonly MemberChangesRow[];
  onClose: () => void;
}

export function GatherTicketWork({ issueId, members, onClose }: GatherTicketWorkProps) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(issueId);
  const [key, setKey] = useState(issueId);
  const [picks, setPicks] = useState<Record<string, number>>({});
  // The dry run's answer and the exact picks it was made for: Confirm sends those picks, never the current ones.
  const [plan, setPlan] = useState<{ result: AdoptResult; picks: Array<{ project: string; pr: number }> } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const { data: projects = [] } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000 });
  const search = useQuery({ queryKey: ['ticket-work', key], queryFn: () => searchTicket(key), retry: false, staleTime: 0, gcTime: 0, refetchOnWindowFocus: false });

  const runSearch = () => {
    const next = draft.trim();
    if (!next) return;
    setPicks({});
    setPlan(null);
    setError(null);
    if (next === key) void search.refetch();
    else setKey(next);
  };

  const pick = (projectKey: string, number: number) => {
    setPlan(null);
    setError(null);
    setPicks((current) => {
      const next = { ...current };
      if (next[projectKey] === number) delete next[projectKey];
      else next[projectKey] = number;
      return next;
    });
  };

  const pickList = Object.entries(picks).map(([project, pr]) => ({ project, pr }));

  const attach = async () => {
    const sent = pickList;
    setBusy(true);
    setError(null);
    const outcome = await postAdopt(issueId, sent, true).then((result) => ({ result }), (err: unknown) => ({ err }));
    setBusy(false);
    if ('err' in outcome) setError(outcome.err instanceof Error ? outcome.err.message : String(outcome.err));
    else setPlan({ result: outcome.result, picks: sent });
  };

  const confirm = async () => {
    if (!plan) return;
    const confirmed = plan.picks;
    setBusy(true);
    setError(null);
    const failure = await postAdopt(issueId, confirmed, false).then(() => null, (err: unknown) => err);
    setBusy(false);
    if (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return;
    }
    void queryClient.invalidateQueries({ queryKey: issueMembersQueryKey(issueId) });
    toast.success(`Attached ${confirmed.map((entry) => `${entry.project} #${entry.pr}`).join(' and ')}`);
    // Closing selects a tab, so a panel that the operator left meanwhile does not close.
    if (panelRef.current) onClose();
  };

  const result = search.data;
  const homeError = result && 'error' in result.home ? result.home.error : null;

  return (
    <section ref={panelRef} data-testid="gather-ticket-work" aria-label="Gather PRs by ticket key" className="rounded-md border border-border bg-card p-4">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-[14px] font-medium text-foreground">Gather PRs by ticket key</h3>
          <p className="mt-1 max-w-[640px] text-[12px] text-muted-foreground">
            Overdeck searches every registered project for open and merged PRs and branches that name the key in the branch name, PR title, PR body or a commit message. Nothing is attached until you confirm.
          </p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close" className="rounded-md p-1 text-muted-foreground hover:text-foreground"><X aria-hidden className="h-4 w-4" /></button>
      </div>

      <form className="mt-3 flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); runSearch(); }}>
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          disabled={busy}
          aria-label="Ticket key"
          data-testid="gather-key"
          className="h-8 w-[170px] rounded-md border border-input bg-background px-2.5 font-mono-ui text-[13px] text-foreground"
        />
        <span className="text-[12px] text-muted-foreground">in all {projects.length} projects</span>
        <button type="submit" disabled={search.isFetching || busy} className="inline-flex h-8 items-center gap-[6px] rounded-md border border-border px-2.5 text-[12px] text-foreground hover:bg-accent disabled:text-muted-foreground">
          <Search aria-hidden className="h-3.5 w-3.5" />Search again
        </button>
      </form>

      {search.isFetching ? <p data-testid="gather-searching" role="status" className="mt-3 text-[12px] text-muted-foreground">Searching {projects.length} projects…</p> : null}
      {search.isError ? <p role="alert" className="mt-3 text-[12px] text-destructive">{search.error.message}</p> : null}
      {homeError ? <p role="alert" className="mt-3 text-[12px] text-destructive">{homeError}</p> : null}

      {result && !search.isFetching && result.projects.some((project) => project.truncated) ? (
        <p data-testid="gather-truncated" className="mt-3 text-[12px] text-muted-foreground">
          {`The forge returned only part of the matches for ${result.projects.filter((project) => project.truncated).map((project) => project.projectKey).join(', ')}, so this list may be incomplete.`}
        </p>
      ) : null}
      {result && !search.isFetching ? (
        <ul className="mt-3" data-testid="gather-results">
          {result.projects.every((project) => project.prs.length === 0 && project.branchesWithoutPr.length === 0 && !project.error) ? (
            <li className="py-2 text-[12px] text-muted-foreground">No PR or branch in any registered project names {result.key}.</li>
          ) : null}
          {result.projects.flatMap((project) => project.prs.map((pr) => {
            const inWorkspace = alreadyMember(members, project.projectKey, pr.number);
            const chosen = picks[project.projectKey];
            const blocked = chosen !== undefined && chosen !== pr.number;
            return (
              <li key={`${project.projectKey}#${pr.number}`} className="flex gap-3 border-t border-border py-2.5">
                <input
                  type="checkbox"
                  data-testid={`gather-pick-${project.projectKey}-${pr.number}`}
                  aria-label={`${project.projectKey} #${pr.number}`}
                  checked={inWorkspace || chosen === pr.number}
                  disabled={inWorkspace || blocked || plan !== null || busy}
                  onChange={() => pick(project.projectKey, pr.number)}
                  className="mt-[3px]"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-mono-ui text-[13px] text-foreground">{project.projectKey} #{pr.number}</span>
                    <span className="min-w-0 truncate text-[13px] text-foreground">{pr.title}</span>
                    <span className={cn('ml-auto text-[12px]', pr.state === 'merged' ? 'text-success-foreground' : 'text-muted-foreground')}>
                      {pr.state === 'merged' ? 'Merged' : pr.state === 'open' ? 'Open' : 'Closed'}
                    </span>
                  </div>
                  <div className="truncate font-mono-ui text-[11px] text-muted-foreground">{pr.headRef}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {matchedText(pr.matchedBy)}{inWorkspace ? ' · already in this workspace' : blocked ? ' · one PR per project' : ''}
                  </div>
                </div>
              </li>
            );
          }))}
          {result.projects.flatMap((project) => project.branchesWithoutPr.map((branch) => (
            <li key={`${project.projectKey}:${branch}`} className="border-t border-border py-2 text-[12px] text-muted-foreground">
              <span className="font-mono-ui">{project.projectKey}</span> has branch <span className="font-mono-ui">{branch}</span> with no PR. Open a PR to gather it.
            </li>
          )))}
          {result.projects.filter((project) => project.error).map((project) => (
            <li key={`${project.projectKey}:error`} role="alert" className="border-t border-border py-2 text-[12px] text-destructive">
              Could not search {project.projectKey}: {project.error}
            </li>
          ))}
        </ul>
      ) : null}

      {plan ? (
        <div data-testid="gather-plan" className="mt-3 rounded-md border border-border px-3 py-2 text-[12px]">
          <div className="text-foreground">Attach these PRs to {issueId}?</div>
          <ul className="mt-1 text-muted-foreground">
            {plan.result.members.filter((member) => member.state === 'planned').map((member) => (
              <li key={member.key} className="font-mono-ui">{member.key} #{member.pr.number} · {member.branch} → {member.targetBranch}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {error ? <p data-testid="gather-error" role="alert" className="mt-3 text-[12px] text-destructive">{error}</p> : null}

      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <span className="min-w-0 flex-1 text-[12px] text-muted-foreground">Gathered PRs keep their own branch. Overdeck does not rebase or force-push them.</span>
        <button type="button" onClick={onClose} className="rounded-md border border-border px-3 py-1.5 text-[12px] text-foreground hover:bg-accent">Cancel</button>
        {plan ? (
          <button type="button" data-testid="gather-confirm" disabled={busy} onClick={() => void confirm()} className="rounded-md bg-primary px-3 py-1.5 text-[12px] font-medium text-primary-foreground hover:brightness-110 disabled:opacity-60">
            {busy ? 'Attaching…' : `Confirm ${plan.picks.length === 1 ? '1 PR' : `${plan.picks.length} PRs`}`}
          </button>
        ) : (
          <button type="button" data-testid="gather-attach" disabled={busy || pickList.length === 0} onClick={() => void attach()} className="rounded-md bg-primary px-3 py-1.5 text-[12px] font-medium text-primary-foreground hover:brightness-110 disabled:opacity-60">
            {busy ? 'Checking…' : 'Attach'}
          </button>
        )}
      </div>
    </section>
  );
}
