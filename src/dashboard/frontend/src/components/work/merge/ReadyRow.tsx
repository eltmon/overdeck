/**
 * An issue that is ready to merge (PAN-8036): try it in its test stack, read what to test, choose whether it merges by
 * itself, and merge it through the one merge question (`lib/issueMerge.ts`).
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, Circle, ExternalLink, GitMerge, Loader2, RotateCw } from 'lucide-react';
import { toast } from 'sonner';
import { useMergeIssue } from '../../../lib/issueMerge';
import { useBusyText } from '../../../lib/useBusyText';
import { AutoMergeToggle } from '../../AutoMergeToggle';
import { fetchUatContext, rebuildStack, type WorkspaceInfo } from '../../awaitingMergeApi';
import { UatStackStatus } from '../../CommandDeck/UatStackStatus';
import { BUTTON_ICON, PLAIN_BUTTON, PRIMARY_BUTTON } from './buttons';
import { MergeRow, type MergeRowIssue } from './MergeRow';

/** The operations of a workspace during which its stack is on its way. */
const STACK_OPERATIONS = ['containerize', 'start', 'rebuild-stack', 'start-stack', 'stop-stack', 'restart-stack', 'reap-workspace'];

export interface ReadyRowProps extends MergeRowIssue {
  description?: string;
  prUrl?: string;
  /** Undefined until it is read. */
  workspace?: WorkspaceInfo;
  onMerged: () => void;
}

/** What to test, and what the change contains. It reads when it opens. */
function WhatToTest({ issueId, title, description }: { issueId: string; title: string; description?: string }) {
  const { data, isLoading } = useQuery({
    queryKey: ['uat-context', issueId],
    queryFn: () => fetchUatContext(issueId),
    staleTime: 5 * 60_000,
    refetchInterval: false,
    refetchOnWindowFocus: false,
  });
  const criteria = data?.acceptanceCriteria?.filter((criterion) => criterion.title.trim()) ?? [];
  const deliverables = data?.deliverables?.filter((deliverable) => deliverable.title.trim()) ?? [];
  const files = data?.changedFiles ?? [];
  const omitted = data?.changedFilesOmitted ?? Math.max(0, (data?.changedFilesTotal ?? 0) - files.length);
  const proposal = data?.proposal?.trim();

  return (
    <div className="mt-3 rounded-md border border-border bg-muted/20 p-3" data-testid={`merge-uat-context-${issueId}`}>
      <h3 className="mb-2 text-xs font-semibold text-foreground">What to test (UAT)</h3>
      {isLoading ? <p className="mb-2 text-[11px] text-muted-foreground">Loading UAT context…</p> : null}
      {criteria.length > 0 ? (
        <ul className="space-y-1.5">
          {criteria.map((criterion) => (
            <li key={criterion.id} className="flex items-start gap-2 text-xs text-foreground">
              <Circle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 break-words">
                <span>{criterion.title}</span>
                {criterion.itemTitle ? <span className="ml-1 text-[11px] text-muted-foreground">({criterion.itemTitle})</span> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="whitespace-pre-wrap break-words text-xs text-foreground">{description?.trim() || title}</p>
      )}

      <div className="mt-4 border-t border-border pt-3">
        <h3 className="mb-2 text-xs font-semibold text-foreground">Expected changes</h3>
        {deliverables.length > 0 ? (
          <ul className="mb-3 space-y-1.5">
            {deliverables.map((deliverable) => (
              <li key={deliverable.id} className="break-words text-xs text-foreground">
                <span className="font-medium">{deliverable.title}</span>
                {deliverable.action ? <span className="mt-0.5 block text-[11px] text-muted-foreground">{deliverable.action}</span> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className={`mb-3 whitespace-pre-wrap break-words text-xs ${proposal ? 'text-foreground' : 'text-muted-foreground'}`}>
            {proposal || 'No deliverables available.'}
          </p>
        )}
        <div className="space-y-1.5">
          {files.map((file) => (
            <div key={`${file.status}:${file.path}`} className="flex items-start gap-2 font-mono text-[11px] text-muted-foreground">
              <span>{file.status}</span>
              <span className="min-w-0 break-all text-foreground">{file.path}</span>
              <span className="ml-auto shrink-0">+{file.additions}</span>
              <span className="shrink-0">-{file.deletions}</span>
            </div>
          ))}
          {files.length === 0 ? <p className="text-xs text-muted-foreground">No file changes available.</p> : null}
          {files.length > 0 && omitted > 0 ? <p className="text-[11px] text-muted-foreground">+{omitted} more files</p> : null}
        </div>
      </div>
    </div>
  );
}

export function ReadyRow({ description, prUrl, workspace = {}, onMerged, ...issue }: ReadyRowProps) {
  const { issueId, title } = issue;
  const { frontendUrl, apiUrl, stackHealth, containers, pendingOperation } = workspace;
  const queryClient = useQueryClient();
  const { merge, pending: isMerging } = useMergeIssue(issueId);
  const mergeLabel = useBusyText(isMerging, isMerging ? 'Merging…' : 'Merge to main');
  const [open, setOpen] = useState(false);
  const rebuild = useMutation({
    mutationFn: () => rebuildStack(issueId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['workspace', issueId] });
      toast.success(`Rebuilding stack for ${issueId}`, { description: 'UAT environment status is now shown in this row, the issue tree, and the issue slide-out.' });
    },
    onError: (error: Error) => { toast.error(`Stack rebuild failed for ${issueId}`, { description: error.message }); },
  });

  const stackDown = stackHealth?.healthy === false;
  const downReason = stackHealth?.reasons?.[0];
  const stackPending = rebuild.isPending || (pendingOperation?.status === 'running' && STACK_OPERATIONS.includes(pendingOperation.type));
  const rebuildError = pendingOperation?.type === 'rebuild-stack' && pendingOperation.status === 'failed' ? pendingOperation.error : null;

  // While the stack is down its address answers 404, so the row offers to rebuild it.
  const tryIt = stackDown ? (
    <button
      type="button"
      className={PLAIN_BUTTON}
      disabled={rebuild.isPending}
      onClick={() => rebuild.mutate()}
      title={downReason ? `Workspace stack is down: ${downReason}` : 'Workspace stack is down. Rebuild it to UAT.'}
    >
      {rebuild.isPending ? <Loader2 aria-hidden className={`${BUTTON_ICON} animate-spin`} /> : <RotateCw aria-hidden className={BUTTON_ICON} />}
      {rebuild.isPending ? 'Rebuilding…' : 'Rebuild to UAT'}
    </button>
  ) : frontendUrl ? (
    <a className={PLAIN_BUTTON} href={frontendUrl} target="_blank" rel="noreferrer" title="Open the workspace frontend for UAT">
      <ExternalLink aria-hidden className={BUTTON_ICON} />UAT
    </a>
  ) : (
    <button type="button" className={PLAIN_BUTTON} disabled title="No frontend URL: the workspace information is not available">
      <ExternalLink aria-hidden className={BUTTON_ICON} />UAT
    </button>
  );

  return (
    <MergeRow
      {...issue}
      testId={`merge-row-${issueId}`}
      aside={isMerging ? (
        <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
          <Loader2 aria-hidden className="h-3 w-3 animate-spin" />Merge in progress
        </span>
      ) : null}
      facts={prUrl ? (
        <a href={prUrl} target="_blank" rel="noreferrer" data-testid={`merge-pr-link-${issueId}`} className="mt-1 inline-block text-[11px] text-muted-foreground hover:text-foreground hover:underline">
          View PR ↗
        </a>
      ) : null}
      actions={(
        <>
          {tryIt}
          <AutoMergeToggle issueId={issueId} compact />
          <button type="button" className={PRIMARY_BUTTON} data-testid={`merge-btn-${issueId}`} disabled={isMerging} onClick={() => void merge().then((outcome) => { if (outcome === 'started') onMerged(); })}>
            {isMerging ? <Loader2 aria-hidden className={`${BUTTON_ICON} animate-spin`} /> : <GitMerge aria-hidden className={BUTTON_ICON} />}
            {mergeLabel}
          </button>
        </>
      )}
    >
      {stackPending || stackDown || containers ? (
        <div className="mt-3" data-testid={`merge-uat-stack-${issueId}`}>
          <UatStackStatus containers={containers} stackHealth={stackHealth} frontendUrl={frontendUrl} apiUrl={apiUrl} pending={stackPending} density="compact" />
          {rebuildError ? <p className="mt-2 break-words text-[11px] text-destructive-foreground">Rebuild failed: {rebuildError}</p> : null}
        </div>
      ) : null}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
        data-testid={`merge-uat-toggle-${issueId}`}
        className="mt-3 inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        {open ? <ChevronUp aria-hidden className="h-3.5 w-3.5" /> : <ChevronDown aria-hidden className="h-3.5 w-3.5" />}
        What to test / Expected changes
      </button>
      {open ? <WhatToTest issueId={issueId} title={title} description={description} /> : null}
    </MergeRow>
  );
}
