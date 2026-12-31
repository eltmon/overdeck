/**
 * MergePolicySection — the merge-train "Merge policy" roster (PAN-1692).
 *
 * Bulk view of every in-flight issue with a per-row auto-merge toggle and a
 * live auto/hold summary. PAN-3917: rows come from the derived issue state —
 * an issue is in flight once it is working, in review, or ready — and the
 * routing key is read by the shared AutoMergeToggle from
 * /api/merge-train/auto-merge. PAN-8036: the project and the search of Work
 * narrow the rows, and the counts follow.
 */
import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { compareIssueIds } from '@overdeck/contracts';
import { isIssueInFlight } from '../../lib/pipeline-state';
import { useProjectResolver } from '../../lib/selectors/projectOf';
import { useDashboardStore } from '../../lib/store';
import { matchesWorkQuery } from '../../lib/work/workRoute';
import { AutoMergeToggle, useAutoMergePolicyMap } from '../AutoMergeToggle';
import { IssueOpener } from '../issue-link/IssueOpener';
import { IssueStateLine, type IssueStateLineProps } from '../issue-times/IssueStateLine';
import { useStandingOf } from '../issue-times/useWordsOf';

function PolicyRow({ issueId, title, standing }: { issueId: string; title?: string; standing: IssueStateLineProps['standing'] }) {
  return (
    <li data-issue-id={issueId} className="flex items-center gap-2.5 rounded-md px-2 py-1 hover:bg-accent/40">
      <span className="w-20 shrink-0">
        <IssueOpener issueId={issueId} title={title} className="font-mono text-xs text-primary" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        <IssueOpener issueId={issueId} title={title} className="truncate text-xs text-foreground">{title ?? issueId}</IssueOpener>
        <IssueStateLine issueId={issueId} standing={standing} className="text-[11px]" />
      </span>
      <AutoMergeToggle issueId={issueId} variant="segmented" compact />
    </li>
  );
}

export function MergePolicySection({ project, query = '' }: { project?: string | null; query?: string }) {
  const byId = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const issuesRaw = useDashboardStore((s) => s.issuesRaw);
  const policy = useAutoMergePolicyMap();
  const resolver = useProjectResolver();
  const standingOf = useStandingOf();
  const [collapsed, setCollapsed] = useState(false);

  const titleById = new Map<string, string>();
  for (const it of (issuesRaw as Array<{ identifier?: string; title?: string }> | undefined) ?? []) {
    if (it?.identifier && it?.title) titleById.set(it.identifier.toUpperCase(), it.title);
  }
  const rows = Object.values(byId)
    .filter(isIssueInFlight)
    .filter(({ issueId }) => (!project || resolver.issue(issueId) === project)
      && matchesWorkQuery([issueId, titleById.get(issueId.toUpperCase())], query))
    .sort((a, b) => compareIssueIds(a.issueId, b.issueId));

  if (rows.length === 0) return null;

  const autoCount = rows.filter((issue) => policy[issue.issueId.toUpperCase()] === true).length;
  const holdCount = rows.filter((issue) => policy[issue.issueId.toUpperCase()] === false).length;

  return (
    <section aria-label="Merge policy">
      <h2 className="mb-2 text-sm font-semibold text-foreground">
        <button type="button" aria-expanded={!collapsed} onClick={() => setCollapsed((c) => !c)} className="flex w-full items-center gap-2 text-left">
          {collapsed ? <ChevronRight aria-hidden className="h-4 w-4 text-muted-foreground" /> : <ChevronDown aria-hidden className="h-4 w-4 text-muted-foreground" />}
          Merge policy
          <span className="ml-auto text-xs font-normal text-muted-foreground">
            {autoCount} auto · {holdCount} hold · {rows.length} active
          </span>
        </button>
      </h2>
      {!collapsed && (
        <ul className="max-h-56 space-y-1 overflow-y-auto">
          {rows.map((issue) => (
            <PolicyRow
              key={issue.issueId}
              issueId={issue.issueId}
              title={titleById.get(issue.issueId.toUpperCase())}
              standing={standingOf(issue.issueId)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
