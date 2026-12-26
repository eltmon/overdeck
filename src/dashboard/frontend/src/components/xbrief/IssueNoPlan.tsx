/**
 * What the Plan tab shows for an issue without a plan (PAN-7198): why, and what the agent worked from instead.
 * PAN-7324: an issue that a conversation built says so, with a link to that conversation, and shows the message
 * that gave it the job. The issue's own text always comes last.
 */
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useDerivedIssueState } from '../../lib/store';
import type { DerivedIssueState } from '../../types';
import { ChatMarkdown } from '../chat/ChatMarkdown';
import { openConversationRoute } from '../chat/ConversationMachineBanner';
import { useWorkedConversations, wroteIssue } from '../issue-detail/useIssueConversations';
import { useIssueRecord } from '../issue-view/useIssueRecord';

/** The answer of `GET /api/issues/:id/brief` (`src/lib/overdeck/issue-brief.ts`). */
interface IssueBrief {
  text: string;
  truncated: boolean;
  source: 'brief-file' | 'handoff-doc' | 'message';
  conversation: { name: string; title: string | null };
  /** When the message was sent, for the source `message`. */
  at?: string;
}

const BRIEF_HEADING: Record<IssueBrief['source'], string> = {
  'brief-file': 'What the agent worked from: the handoff brief',
  'handoff-doc': 'What the agent worked from: the handoff document',
  message: 'The message that gave the job',
};

function briefNote({ at, conversation: { title } }: IssueBrief): string | null {
  const sent = at ? `Sent ${new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : null;
  const from = title ? `rom the conversation “${title}”` : null;
  if (sent && from) return `${sent}, f${from}`;
  return sent ?? (from && `F${from}`);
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
  // An agent works in the issue's own workspace; its sentence is `sentenceFor`'s.
  const author = useWorkedConversations(issueId, wentOn).data?.find((row) => wroteIssue(row) && !row.name.startsWith('agent-'));
  return (
    <div data-testid="issue-no-plan" className="max-w-[860px] space-y-[18px]">
      {author ? (
        <p data-testid="issue-built-in-conversation" className="text-[13px] text-body-foreground">
          This issue was built in a conversation without a plan:{' '}
          <button type="button" className="text-primary-ink hover:underline" onClick={() => openConversationRoute(author.name)}>{author.title || author.name}</button>
        </p>
      ) : <p className="text-[13px] text-body-foreground">{sentenceFor(plan)}</p>}
      {brief ? (
        <Source heading={BRIEF_HEADING[brief.source]} note={briefNote(brief)}>
          <ChatMarkdown text={brief.text} issueId={issueId} variant="document" />
          {brief.truncated ? <p className={NOTE}>The {brief.source === 'message' ? 'message' : 'brief'} is longer than what is shown here.</p> : null}
        </Source>
      ) : null}
      {isLoading ? null : (
        <Description
          issueId={issueId}
          heading={plan === 'missing' && !author && !brief ? 'What the agent worked from: the issue’s description' : 'The issue’s description'}
        />
      )}
    </div>
  );
}
