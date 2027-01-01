/**
 * Recent sessions on the Usage page (PAN-6056 WI-21): the 20 most recently
 * active sessions in the period. A row opens its issue when it has a real
 * issue id, else its conversation when the conversation list has one whose
 * session name is the row's agent, else nothing.
 */
import { useQueryClient } from '@tanstack/react-query';

import { useMoneyFormat } from '../../../lib/displayCurrency';
import { IssuePeek } from '../../issue-detail/IssuePeek';
import { IssueAnchor } from '../../issue-link/IssueAnchor';
import { openConversationRoute } from '../../chat/ConversationMachineBanner';
import type { Conversation } from '../../CommandDeck/ConversationList';
import { formatTokenCount } from '../format';
import type { UsageSessionRow } from '../usageTypes';
import { PlanCost } from './PlanBadge';

const REAL_ISSUE_ID = /^[A-Z][A-Z0-9]*-\d+$/i;
const WHEN = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** PAN-7112: cells a narrow page leaves out, so that the model and the cost stay readable. */
const WIDE = 'hidden @[640px]/usage:block';
const WIDEST = 'hidden @[900px]/usage:block';
const ROW = 'flex flex-wrap items-center gap-2 px-2 py-1.5 text-sm @[640px]/usage:flex-nowrap';

/** Where a session row leads: its issue, its conversation, or nowhere. */
export function sessionTarget(row: UsageSessionRow, conversations: readonly Conversation[]): { kind: 'issue'; id: string } | { kind: 'conversation'; name: string } | null {
  if (REAL_ISSUE_ID.test(row.issueId)) return { kind: 'issue', id: row.issueId.toUpperCase() };
  const conversation = conversations.find((candidate) => candidate.tmuxSession === row.agentId);
  return conversation ? { kind: 'conversation', name: conversation.name } : null;
}

export function RecentSessions({ sessions }: { sessions: UsageSessionRow[] }) {
  const { formatCost } = useMoneyFormat();
  const conversations = useQueryClient().getQueryData<Conversation[]>(['conversations']) ?? [];
  const cells = `${WIDEST} w-20 text-right font-mono-ui`;
  return (
    <section className="rounded-md border border-border bg-card" data-testid="usage-recent-sessions">
      <h2 className="border-b border-border px-3 py-2 text-sm font-medium">Recent sessions</h2>
      <div className="flex items-center gap-2 border-b border-border px-2 py-1.5 text-xs text-muted-foreground">
        <span className="w-32">Last active</span><span className={`${WIDE} w-28`}>Project</span><span className={`${WIDE} flex-1`}>Model</span>
        <span className={`${WIDEST} w-16 text-right`}>Events</span><span className={`${WIDEST} w-20 text-right`}>Input</span><span className={`${WIDEST} w-20 text-right`}>Output</span>
        <span className={`${WIDEST} w-20 text-right`}>Cache read</span><span className="ml-auto w-32 text-right">Cost</span>
      </div>
      {sessions.length === 0 && <div className="px-3 py-2 text-sm text-muted-foreground">No sessions in this period.</div>}
      {sessions.map((row) => {
        const target = sessionTarget(row, conversations);
        const content = (
          <>
            <span className="w-32 text-muted-foreground">{row.lastTs > 0 ? WHEN.format(new Date(row.lastTs)) : '—'}</span>
            <span className={`${WIDE} w-28 truncate font-mono-ui`}>{row.project}</span>
            <span className="order-last basis-full truncate font-mono-ui @[640px]/usage:order-none @[640px]/usage:flex-1">{row.topModel}</span>
            <span className={`${WIDEST} w-16 text-right font-mono-ui`}>{row.events.toLocaleString()}</span>
            <span className={cells}>{formatTokenCount(row.input)}</span>
            <span className={cells}>{formatTokenCount(row.output)}</span>
            <span className={cells}>{formatTokenCount(row.cacheRead)}</span>
            <span className="ml-auto w-32 text-right font-mono-ui"><PlanCost planShare={row.planShare}>{formatCost(row.cost)}</PlanCost></span>
          </>
        );
        const testId = `session-${row.sessionId}`;
        if (!target) return <div key={row.sessionId} data-testid={testId} className={ROW}>{content}</div>;
        const props = { 'data-testid': testId, 'data-link': target.kind, className: `list-row w-full text-left ${ROW}` };
        return target.kind === 'issue' ? (
          <IssuePeek key={row.sessionId} issueId={target.id}>
            <IssueAnchor {...props} issueId={target.id} title={`Open ${target.id}`}>{content}</IssueAnchor>
          </IssuePeek>
        ) : (
          <button key={row.sessionId} {...props} type="button" onClick={() => openConversationRoute(target.name)} title="Open the conversation">{content}</button>
        );
      })}
    </section>
  );
}
