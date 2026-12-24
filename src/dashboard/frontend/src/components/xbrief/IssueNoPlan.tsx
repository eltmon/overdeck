/** What the Plan tab shows for an issue without a plan (PAN-7198): why, and what the agent worked from instead. */
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useDerivedIssueState } from '../../lib/store';
import type { DerivedIssueState } from '../../types';
import { ChatMarkdown } from '../chat/ChatMarkdown';
import { useIssueRecord } from '../issue-view/useIssueRecord';

/** The answer of `GET /api/issues/:id/brief` (`src/lib/overdeck/issue-brief.ts`). */
interface IssueBrief {
  text: string;
  truncated: boolean;
  source: 'brief-file' | 'handoff-doc';
  conversation: { name: string; title: string | null };
}

function useIssueBrief(issueId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['issue-brief', issueId],
    queryFn: async () => {
      const response = await fetch(`/api/issues/${issueId}/brief`);
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
      return ((await response.json()) as { brief: IssueBrief | null }).brief;
    },
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

function sentenceFor(plan: DerivedIssueState['plan']): string {
  switch (plan) {
    case 'planning': return 'A plan is being written now.';
    case 'missing': return 'This issue was started without a plan.';
    case 'unrecorded': return 'No plan is on record for this issue.';
    default: return 'This issue has no plan yet.';
  }
}

const HEADING = 'text-[13px] font-semibold text-foreground';
const NOTE = 'text-[12px] text-muted-foreground';

function Source({ heading, note, children }: { heading: string; note?: string | null; children: ReactNode }) {
  return (
    <section className="space-y-[8px]">
      <h3 className={HEADING}>{heading}</h3>
      {note ? <p className={NOTE}>{note}</p> : null}
      {children}
    </section>
  );
}

function Description({ issueId, heading }: { issueId: string; heading: string }) {
  const { issue, status } = useIssueRecord(issueId);
  const text = issue?.description?.trim();
  return (
    <Source heading={heading}>
      {text ? <ChatMarkdown text={text} issueId={issueId} variant="document" />
        : <p className={NOTE}>{status === 'loading' ? 'Loading the description…' : status === 'ready' ? 'The issue has no description.' : 'The description could not be loaded.'}</p>}
      {text && issue?.descriptionTruncated ? <p className={NOTE}>The description is longer than what is shown here.</p> : null}
    </Source>
  );
}

export function IssueNoPlan({ issueId }: { issueId: string }) {
  const plan = useDerivedIssueState(issueId)?.plan;
  const wentOn = plan === 'missing' || plan === 'unrecorded';
  const { data: brief, isLoading } = useIssueBrief(issueId, wentOn);
  const title = brief?.conversation.title;
  return (
    <div data-testid="issue-no-plan" className="max-w-[860px] space-y-[18px]">
      <p className="text-[13px] text-body-foreground">{sentenceFor(plan)}</p>
      {isLoading ? null : brief ? (
        <Source
          heading={`What the agent worked from: the handoff ${brief.source === 'brief-file' ? 'brief' : 'document'}`}
          note={title ? `From the conversation “${title}”` : null}
        >
          <ChatMarkdown text={brief.text} issueId={issueId} variant="document" />
          {brief.truncated ? <p className={NOTE}>The brief is longer than what is shown here.</p> : null}
        </Source>
      ) : (
        <Description
          issueId={issueId}
          heading={plan === 'missing' ? 'What the agent worked from: the issue’s description' : 'The issue’s description'}
        />
      )}
    </div>
  );
}
