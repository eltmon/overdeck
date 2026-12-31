/**
 * Work, Merge (PAN-8036): everything that merges, on one page. First the issues that a person can merge now, then the
 * merge train, what is blocked, the merge rule of each issue in flight, and the forced merge.
 *
 * The derived state decides which part an issue stands in, so nothing here is stored. The project and the search of Work
 * narrow every list of issues; the project alone narrows the train.
 *
 * See docs/ISSUE-VIEW.md "Work, Merge".
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { issueByIdentifier } from '../../../lib/selectors/issueIndex';
import { useProjectResolver } from '../../../lib/selectors/projectOf';
import { selectAwaitingMerge, selectBlockedFromMerge, selectOpenMergeRequests, useDashboardStore } from '../../../lib/store';
import { matchesWorkQuery } from '../../../lib/work/workRoute';
import type { DerivedIssueState } from '../../../types';
import { fetchWorkspace } from '../../awaitingMergeApi';
import { AcceptanceSummary, useAcceptanceRows } from '../../factory-results';
import { MergePolicySection } from '../../merge-train/MergePolicySection';
import { MergeTrainSection } from '../../merge-train/MergeTrainSection';
import { BlockedRow } from './BlockedRow';
import { ForceRow } from './ForceRow';
import { NOT_READY_ID } from './notReadyLink';
import { ReadyRow } from './ReadyRow';

export interface WorkMergeProps {
  /** A registered project key; `null` shows all projects. */
  project: string | null;
  query: string;
  onOpenProject?: (deckKey: string) => void;
}

/** Overdeck itself first, because it builds the others, then by number. */
const PREFIX_ORDER = ['PAN', 'KRUX'];
function byProjectAndNumber(a: DerivedIssueState, b: DerivedIssueState): number {
  const rank = ({ issueId }: DerivedIssueState) => {
    const at = PREFIX_ORDER.indexOf(issueId.toUpperCase().split('-')[0]!);
    return at === -1 ? PREFIX_ORDER.length : at;
  };
  return rank(a) - rank(b) || a.issueId.localeCompare(b.issueId);
}

const HEADING = 'text-sm font-semibold text-foreground';
const HINT = 'mb-3 text-xs text-muted-foreground';
const Count = ({ children }: { children: ReactNode }) => <span className="ml-1.5 font-normal text-muted-foreground">{children}</span>;

export function WorkMerge({ project, query, onOpenProject }: WorkMergeProps) {
  const queryClient = useQueryClient();
  const issuesRaw = useDashboardStore((state) => state.issuesRaw);
  const awaiting = useDashboardStore(selectAwaitingMerge);
  const blockedAll = useDashboardStore(selectBlockedFromMerge);
  const openAll = useDashboardStore(selectOpenMergeRequests);
  const resolver = useProjectResolver();
  // "Acceptance in Work" of a project links to this part (PAN-8037).
  const [linked] = useState(() => window.location.hash === `#${NOT_READY_ID}`);
  const [forceOpen, setForceOpen] = useState(linked);
  const notReadyRef = useRef<HTMLElement>(null);

  const issueOf = (issueId: string) => issueByIdentifier(issuesRaw, issueId);
  const shown = ({ issueId }: DerivedIssueState) =>
    (!project || resolver.issue(issueId) === project) && matchesWorkQuery([issueId, issueOf(issueId)?.title], query);
  // The tracker owns the cancellation: a canceled issue never merges.
  const ready = awaiting.filter((derived) => shown(derived) && issueOf(derived.issueId)?.state !== 'canceled').sort(byProjectAndNumber);
  const blocked = blockedAll.filter(shown);
  const notReady = openAll.filter(shown);
  const acceptance = useAcceptanceRows(
    [...ready, ...blocked, ...(forceOpen ? notReady : [])].map(({ issueId }) => ({ issueId, projectKey: resolver.issue(issueId) })),
  );

  const rowOf = ({ issueId }: DerivedIssueState) => {
    const issue = issueOf(issueId);
    const projectKey = resolver.issue(issueId);
    const view = acceptance.get(issueId.toUpperCase());
    return {
      issueId,
      title: issue?.title ?? issueId,
      trackerUrl: issue?.url,
      acceptance: projectKey && view?.status === 'ready' ? <AcceptanceSummary view={view} projectKey={projectKey} variant="row" /> : undefined,
    };
  };

  // On a cold load the part comes later than the page. It is scrolled to once, not again after each change of the filter.
  const goToNotReady = useRef(linked);
  const hasNotReady = notReady.length > 0;
  useEffect(() => {
    if (!hasNotReady || !goToNotReady.current) return;
    goToNotReady.current = false;
    notReadyRef.current?.scrollIntoView({ block: 'start' });
  }, [hasNotReady]);

  const workspaces = useQueries({
    queries: ready.map(({ issueId }) => ({ queryKey: ['workspace', issueId], queryFn: () => fetchWorkspace(issueId), staleTime: 30_000 })),
  });
  const onMerged = (issueId: string) => {
    void queryClient.invalidateQueries({ queryKey: ['workspace', issueId] });
    void queryClient.invalidateQueries({ queryKey: ['command-deck-projects'] });
  };

  return (
    <div data-component="work-merge" className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl space-y-8 px-4 py-5 sm:px-6">
        <section aria-label="Ready to merge">
          <h2 className={`mb-3 ${HEADING}`}>Ready to merge<Count>{ready.length}</Count></h2>
          {ready.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">
              {project || query.trim()
                ? 'Nothing that is ready to merge matches the filter.'
                : 'Nothing is ready to merge. An issue stands here when its review is approved and its tests are green.'}
            </p>
          ) : (
            <ul className="space-y-3">
              {ready.map((derived, at) => {
                const workspace = workspaces[at]?.data;
                return (
                  <ReadyRow
                    key={derived.issueId}
                    {...rowOf(derived)}
                    description={issueOf(derived.issueId)?.description}
                    prUrl={derived.pr?.url ?? workspace?.mrUrl}
                    workspace={workspace}
                    onMerged={() => onMerged(derived.issueId)}
                  />
                );
              })}
            </ul>
          )}
        </section>

        <MergeTrainSection project={project} query={query} onOpenProject={onOpenProject} />

        {blocked.length > 0 ? (
          <section aria-label="Blocked">
            <h2 className={HEADING}>Blocked<Count>{blocked.length}</Count></h2>
            <p className={HINT}>Its tests failed, or it conflicts with main. Fix that, and it comes back.</p>
            <ul className="space-y-3">
              {blocked.map((derived) => <BlockedRow key={derived.issueId} {...rowOf(derived)} pr={derived.pr} />)}
            </ul>
          </section>
        ) : null}

        <MergePolicySection project={project} query={query} />

        {hasNotReady ? (
          <section ref={notReadyRef} id={NOT_READY_ID} aria-label="Not ready, merge anyway">
            <h2 className={HEADING}>
              <button type="button" aria-expanded={forceOpen} onClick={() => setForceOpen((was) => !was)} className="flex w-full items-center gap-2 text-left">
                {forceOpen ? <ChevronDown aria-hidden className="h-4 w-4 text-muted-foreground" /> : <ChevronRight aria-hidden className="h-4 w-4 text-muted-foreground" />}
                <span>Not ready, merge anyway<Count>{notReady.length}</Count></span>
              </button>
            </h2>
            <p className={HINT}>Open pull requests without an approval or without green tests. Merging here skips steps of Overdeck.</p>
            {forceOpen ? (
              <ul className="space-y-3">
                {notReady.map((derived) => <ForceRow key={derived.issueId} {...rowOf(derived)} pr={derived.pr} />)}
              </ul>
            ) : null}
          </section>
        ) : null}
      </div>
    </div>
  );
}
