/** PAN-7108: project settings control for who owns a project's ticket status. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { useOptimisticProjectSetting } from './useOptimisticProjectSetting';

type StatusOwner = 'overdeck' | 'tracker';
type StatusOwnerTracker = 'jira' | 'linear' | 'rally' | null;
interface StatusOwnerView {
  value: StatusOwner;
  tracker: StatusOwnerTracker;
  /** PAN-7293: the repository whose issues Overdeck reads while the project names Linear or Rally. */
  issuesOnGitHub?: string;
}

const TRACKER_LABEL: Record<Exclude<StatusOwnerTracker, null>, string> = { jira: 'Jira', linear: 'Linear', rally: 'Rally' };

export function TicketStatusOwnerSetting({ projectKey }: { projectKey: string }) {
  const queryKey = ['project-status-owner', projectKey] as const;
  const queryClient = useQueryClient();
  const { data, isError } = useQuery({
    queryKey,
    queryFn: async (): Promise<StatusOwnerView> => {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectKey)}/status-owner`);
      // A missing project (404) is a real error, not the route's "tracker:
      // null" success response for an unsupported tracker (GitHub/GitLab) —
      // conflating the two would render "Issues live on GitHub or GitLab" for
      // a project that was removed, not one that was never eligible.
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    enabled: !!projectKey,
  });

  const mutation = useOptimisticProjectSetting<StatusOwnerView, StatusOwner, StatusOwnerView>({
    queryKey,
    mutationFn: async (next) => {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectKey)}/status-owner`, {
        method: 'POST',
        headers: await dashboardMutationJsonHeaders(),
        body: JSON.stringify({ value: next }),
      });
      const payload = await res.json().catch(() => ({})) as Partial<StatusOwnerView> & { error?: string };
      if (!res.ok) throw new Error(payload.error ?? `HTTP ${res.status}`);
      return payload as StatusOwnerView;
    },
    optimistic: (previous, next) => ({ value: next, tracker: previous?.tracker ?? null }),
    onConfirmed: async (result) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, result);
      // The project page names an unclear tracker setting (PAN-7293), and this may have settled it.
      void queryClient.invalidateQueries({ queryKey: ['registered-projects'] });
    },
    errorLabel: 'Failed to save the ticket status setting',
  });

  // A failed background refetch must not replace an already-loaded control
  // with the error line — only the initial load has no data to fall back on.
  if (isError && !data) {
    return (
      <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-border pt-3">
        <span className="text-[13px] text-foreground">Ticket status</span>
        <span className="text-[11px] text-destructive-foreground">Could not load this setting.</span>
      </div>
    );
  }

  if (data && data.tracker === null) {
    return (
      <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-border pt-3">
        <span className="text-[13px] text-foreground">Ticket status</span>
        <span className="text-[11px] text-muted-foreground">Issues live on GitHub or GitLab, so Overdeck keeps their status.</span>
      </div>
    );
  }

  const trackerLabel = data?.tracker ? TRACKER_LABEL[data.tracker] : null;
  const options: Array<{ v: StatusOwner; label: string }> = [
    { v: 'overdeck', label: 'Overdeck' },
    { v: 'tracker', label: trackerLabel ?? 'Tracker' },
  ];

  return (
    <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-border pt-3">
      <span className="text-[13px] text-foreground">Ticket status</span>
      <div aria-busy={mutation.isPending} style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
        {options.map((o, i) => {
          const active = data?.value === o.v;
          return (
            <button
              key={o.v}
              type="button"
              aria-label={`Ticket status: ${o.label}`}
              aria-pressed={active}
              disabled={data === undefined || mutation.isPending}
              onClick={() => mutation.mutate(o.v)}
              style={{
                appearance: 'none',
                border: 0,
                borderLeft: i === 0 ? 0 : '1px solid var(--border)',
                padding: '6px 12px',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
                background: active ? 'color-mix(in srgb, var(--primary) 16%, transparent)' : 'transparent',
                color: active ? 'var(--primary-ink)' : 'var(--muted-foreground)',
              }}
            >
              {o.label}
            </button>
          );
        })}
      </div>
      {mutation.isPending && <span role="status" className="text-[11px] text-muted-foreground" data-testid="status-owner-saving">Saving…</span>}
      <span className="text-[11px] text-muted-foreground">
        {data?.value === 'tracker'
          ? "Overdeck never changes the ticket's status. Pull request links are still added."
          : 'Overdeck moves the ticket as work progresses.'}
      </span>
      {data?.value === 'overdeck' && data.issuesOnGitHub && trackerLabel && (
        <span className="basis-full text-[11px] text-muted-foreground">
          Overdeck reads this project&apos;s issues from GitHub ({data.issuesOnGitHub}). Choose {trackerLabel} only if the tickets are there: its issue numbers then no longer mean GitHub issues.
        </span>
      )}
    </div>
  );
}
