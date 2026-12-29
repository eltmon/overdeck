/**
 * One row of today's spend in Work → Analytics (PAN-7871): an issue, an agent,
 * a conversation, or spend that names no issue. The whole row is the link to
 * what it names. Titles come from the browser's issue list; an issue that is
 * not in it shows its number alone.
 */
import type { ReactNode } from 'react';

import { agentWorkWords } from '../../lib/agentConversation';
import { workHrefWith } from '../../lib/work/workRoute';
import { Money } from '../shared/Money';
import { AppLink } from './AppLink';

export type SpendBucket = 'CONVERSATIONS' | 'FLYWHEEL' | 'UNATTRIBUTED';

/** `SpenderRow` of src/dashboard/server/services/today-spend.ts. */
export interface Spender {
  agentId: string;
  cost: number;
  kind: 'agent' | 'conversation' | 'session';
  issueId: string | null;
  bucket: SpendBucket | null;
  conversation: { name: string; title: string | null } | null;
}

export interface SpendIssue { issueId: string; kind: 'issue' | 'bucket'; cost: number }

export type IssueTitles = Record<string, string | undefined>;

export const BUCKET_NAMES: Record<SpendBucket, string> = {
  CONVERSATIONS: 'Conversations without an issue',
  FLYWHEEL: "The Flywheel's own work",
  UNATTRIBUTED: 'Sessions Overdeck cannot assign',
};

export function asBucket(value: string | null): SpendBucket | null {
  return value !== null && Object.hasOwn(BUCKET_NAMES, value) ? (value as SpendBucket) : null;
}

interface RowText {
  name: string;
  detail?: string;
  /** Null: there is nothing to open. */
  href: string | null;
  issueId?: string | null;
}

function issueText({ issueId, kind }: SpendIssue, search: string, titles: IssueTitles): RowText {
  const bucket = kind === 'bucket' ? asBucket(issueId) : null;
  if (bucket) return { name: BUCKET_NAMES[bucket], detail: 'Shows the list', href: workHrefWith(search, { spend: bucket }) };
  const title = titles[issueId.toUpperCase()];
  return { name: title ?? issueId, detail: title && issueId, href: workHrefWith(search, { issue: issueId }), issueId };
}

function spenderText(row: Spender, search: string, titles: IssueTitles, inBucket: boolean): RowText {
  const { agentId, kind, issueId, bucket, conversation } = row;
  if (conversation) {
    return {
      name: conversation.title ?? conversation.name,
      detail: ['Conversation', issueId].filter(Boolean).join(' · '),
      href: `/conv/${encodeURIComponent(conversation.name)}`,
      issueId,
    };
  }
  if (!issueId) {
    return { name: 'Session Overdeck cannot assign', detail: agentId, href: inBucket || !bucket ? null : workHrefWith(search, { spend: bucket }) };
  }
  const issue = titles[issueId.toUpperCase()] ?? issueId;
  return {
    name: `${kind === 'agent' ? agentWorkWords(agentId) : 'Helper session'} · ${issue}`,
    detail: `${issueId} · ${agentId}`,
    href: workHrefWith(search, kind === 'agent' ? { issue: issueId, tab: 'conversation', agent: agentId } : { issue: issueId }),
    issueId,
  };
}

function SpendRow({ rank, cost, text: { name, detail, href, issueId } }: { rank: number; cost: number; text: RowText }) {
  const content = (
    <>
      <span className="w-4 shrink-0 text-right text-[12px] tabular-nums text-muted-foreground">{rank}</span>
      <span className="min-w-0 flex-1" title={detail ? `${name}\n${detail}` : name}>
        <span className="block truncate text-[13px] text-foreground">{name}</span>
        {detail && <span className="block truncate text-[12px] text-muted-foreground">{detail}</span>}
      </span>
      <Money usd={cost} className="shrink-0 text-[13px] tabular-nums text-signal-cost-foreground" />
    </>
  );
  const layout = 'flex items-center gap-3 rounded-[var(--radius-sm)] px-2 py-2';
  if (!href) return <div className={layout}>{content}</div>;
  return (
    <AppLink
      href={href}
      data-issue-id={issueId ?? undefined}
      className={`list-row ${layout} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
    >
      {content}
    </AppLink>
  );
}

/** A titled list of rows, or `empty` when there are none. */
export function SpendList({ title, testId, empty, children, count, aside }: {
  title: string;
  testId: string;
  empty: string;
  count: number;
  children: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <section data-testid={testId} aria-label={title} className="min-w-0 rounded-lg border border-border bg-card px-2 pb-2 pt-3">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 px-2">
        <h2 className="text-[15px] font-medium text-foreground">{title}</h2>
        {aside}
      </div>
      {count === 0 ? <p className="px-2 py-4 text-[13px] text-muted-foreground">{empty}</p> : <ol>{children}</ol>}
    </section>
  );
}

export function IssueRows({ rows, search, titles }: { rows: SpendIssue[]; search: string; titles: IssueTitles }) {
  return rows.map((row, index) => (
    <li key={row.issueId}><SpendRow rank={index + 1} cost={row.cost} text={issueText(row, search, titles)} /></li>
  ));
}

/** `inBucket`: the rows are the bucket's own list, so a session that only leads there leads nowhere. */
export function SpenderRows({ rows, search, titles, inBucket = false }: { rows: Spender[]; search: string; titles: IssueTitles; inBucket?: boolean }) {
  return rows.map((row, index) => (
    <li key={`${row.kind}:${row.agentId}`}><SpendRow rank={index + 1} cost={row.cost} text={spenderText(row, search, titles, inBucket)} /></li>
  ));
}
