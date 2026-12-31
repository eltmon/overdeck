/**
 * PAN-8091: project settings control for the GitHub repository of the tickets. It is not optimistic: the server reads
 * both repositories first and can refuse.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { issueTrackerQueryKey } from '../Stage/HomePane/projectIssuesApi';

interface IssuesRepoView {
  value: string | null;
  code: string | null;
  unsupported: string | null;
  openWorkspaces: string[];
}

export function IssuesRepoSetting({ projectKey }: { projectKey: string }) {
  const queryKey = ['project-issues-repo', projectKey] as const;
  const url = `/api/projects/${encodeURIComponent(projectKey)}/issues-repo`;
  const queryClient = useQueryClient();
  /** What the person typed, or null while the field shows the saved value. */
  const [draft, setDraft] = useState<string | null>(null);

  const { data, isError } = useQuery({
    queryKey,
    queryFn: async (): Promise<IssuesRepoView> => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    enabled: !!projectKey,
  });

  const save = useMutation({
    mutationFn: async (value: string | null): Promise<IssuesRepoView & { warning: string | null }> => {
      const res = await fetch(url, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify({ value }) });
      const payload = await res.json().catch(() => ({})) as IssuesRepoView & { warning: string | null; error?: string };
      if (!res.ok) throw new Error(payload.error ?? `HTTP ${res.status}`);
      return payload;
    },
    onSuccess: async ({ warning: _warning, ...view }) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, view);
      setDraft(null);
      for (const changed of [['registered-projects'], ['command-deck-projects'], ['project-pipeline-membership', projectKey], issueTrackerQueryKey(projectKey)]) {
        void queryClient.invalidateQueries({ queryKey: changed });
      }
    },
  });

  const saved = data?.value ?? '';
  const text = draft ?? saved;
  const open = data?.openWorkspaces ?? [];
  const locked = data === undefined || open.length > 0 || save.isPending;
  const unchanged = text.trim() === saved;

  return (
    <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-border pt-3">
      <span className="text-[13px] text-foreground">Tickets repository</span>
      {isError && !data ? (
        <span className="text-[11px] text-destructive-foreground">Could not load this setting.</span>
      ) : data?.unsupported ? (
        <span className="text-[11px] text-muted-foreground">{data.unsupported}</span>
      ) : (
        <>
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!locked && !unchanged) save.mutate(text.trim() || null);
            }}
          >
            <input
              aria-label="Tickets repository"
              className="w-56 rounded border border-input bg-background px-2 py-1.5 font-mono text-[11px] text-foreground outline-none focus:border-primary disabled:opacity-50"
              placeholder="Same as the code"
              value={text}
              disabled={locked}
              onChange={(event) => {
                setDraft(event.target.value);
                save.reset();
              }}
            />
            <button
              type="submit"
              aria-label="Save tickets repository"
              disabled={locked || unchanged}
              className="rounded bg-primary px-3 py-1.5 text-[11px] font-medium text-primary-foreground disabled:opacity-50"
            >
              {save.isPending ? 'Saving…' : 'Save'}
            </button>
          </form>
          <span className="text-[11px] text-muted-foreground">Keep issues in another GitHub repository than the code.</span>
          {open.length > 0 && (
            <span className="basis-full text-[11px] text-muted-foreground">
              {projectKey} has open workspaces: {open.join(', ')}. Finish or remove them first.
            </span>
          )}
          {save.error && <span role="alert" className="basis-full text-[11px] text-destructive-foreground">{save.error.message}</span>}
          {save.data?.warning && <span role="status" className="basis-full text-[11px] text-warning-foreground">{save.data.warning}</span>}
        </>
      )}
    </div>
  );
}
