/**
 * The page of one epic, `/epics/<key>` (PAN-7139): the tickets under it, their
 * pull requests and conversations, and the one thing to open next. Design:
 * `docs/design/workstreams.md`, approach A.
 *
 * It reads `GET /api/epics/:key` every 3 s while Overdeck still looks for pull
 * requests, else every 30 s, and asks for nothing per ticket. It never changes a
 * tracker and never merges. When the tracker cannot be read, the last answer
 * stays, with its time. A panel opens inside the page; this file owns which one.
 */
import { useEffect, useState, type ReactNode } from 'react';
import type { EpicReadResponse } from '@overdeck/contracts';
import { ChevronDown, ChevronLeft, ChevronRight, ExternalLink, Plus } from 'lucide-react';
import { toast } from 'sonner';

import { useMoneyFormat } from '../../lib/displayCurrency';
import { canLinkConversationToIssue } from '../chat/LinkIssueDialog';
import { useIssueCosts } from '../frame/deck/useIssueCosts';
import type { EpicConversation } from '../issue-detail/useIssueConversations';
import { addEpicItem, removeEpicItem } from './epicApi';
import { EpicAttach } from './EpicAttach';
import { EpicConversations } from './EpicConversations';
import { EpicFoundList } from './EpicFound';
import { epicEntries, epicTickets } from './epicModel';
import { EpicNext } from './EpicNext';
import { noteEpicOpened } from './epicOpened';
import { BUTTON, QUIET_BUTTON } from './EpicParts';
import { EPIC_TRACKER_NAMES, plural } from './epicText';
import { EpicWorkList } from './EpicWorkList';
import { useEpic, useEpicActions, useEpicConversations } from './useEpic';

/** The time of an answer, with its day when that is not today. */
function answerTime(iso: string): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

const withoutPeriod = (text: string) => text.replace(/\.\s*$/, '');

function TryAgain({ onClick }: { onClick: () => void }) {
  return <button type="button" onClick={onClick} className="shrink-0 text-foreground underline hover:no-underline">Try again</button>;
}

function Notice({ children, testId }: { children: ReactNode; testId: string }) {
  return <p role="status" data-testid={testId} className="mt-4 rounded-md border border-border bg-card px-3.5 py-2.5 text-[12px] text-body-foreground [overflow-wrap:anywhere]">{children}</p>;
}

function KeepButton({ epic }: { epic: EpicReadResponse }) {
  const { run } = useEpicActions();
  const { key, kept } = epic;
  const keep = () => addEpicItem(key, { kind: 'kept' });
  const change = () => {
    const done = kept
      ? run(() => removeEpicItem(key, kept.id), { text: `${key} is no longer in Workspaces. What you stored for it stays.`, undo: keep })
      : run(keep, { text: `${key} is in Workspaces now` });
    void done.then((error) => { if (error) toast.error(error); });
  };
  return <button type="button" onClick={change} className={BUTTON}>{kept ? 'Remove from Workspaces' : 'Keep in Workspaces'}</button>;
}

function Header({ epic, conversationCount }: { epic: EpicReadResponse; conversationCount: number }) {
  const tracker = EPIC_TRACKER_NAMES[epic.tracker];
  const repositories = new Set(epicEntries(epic).flatMap((entry) => entry.pullRequests.map((pr) => pr.repository.toLowerCase()))).size;
  const counts = [
    epic.children === 'unsupported' ? null : plural(epic.children.length, 'ticket'),
    plural(repositories, 'repository', 'repositories'),
    plural(conversationCount, 'conversation'),
  ].filter(Boolean).join(' · ');
  return (
    <div className="mt-3 flex flex-col gap-3 @[720px]:flex-row @[720px]:items-start @[720px]:gap-5">
      <div className="min-w-0 flex-1">
        <div className="text-[12px] text-muted-foreground">
          <span className="font-mono-ui text-foreground">{epic.key}</span> · Epic in {tracker}{epic.trackerStatus ? ` · ${epic.trackerStatus}` : ''}
        </div>
        <h1 className="mt-1 break-words text-[26px] font-medium leading-tight tracking-tight text-foreground">{epic.title ?? epic.key}</h1>
        <p data-testid="epic-counts" className="mt-1 font-mono-ui text-[12px] text-muted-foreground">{counts}</p>
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
        <KeepButton epic={epic} />
        {epic.url ? <a href={epic.url} target="_blank" rel="noopener noreferrer" className={BUTTON}>Open in {tracker}<ExternalLink aria-hidden className="h-3 w-3" /></a> : null}
      </div>
    </div>
  );
}

const MAX_NAMED_KEYS = 5;

/** What the search for pull requests has done, and what it could not. */
function SearchLine({ epic, onRetry }: { epic: EpicReadResponse; onRetry: () => void }) {
  const { state, done, total, errors, unsupportedKeys } = epic.prSearch;
  const keys = unsupportedKeys.length > MAX_NAMED_KEYS
    ? `${unsupportedKeys.slice(0, MAX_NAMED_KEYS).join(', ')} and ${unsupportedKeys.length - MAX_NAMED_KEYS} more`
    : unsupportedKeys.join(', ');
  // The server names no repository when the search failed before it reached one.
  const failed = errors.some(({ repository }) => repository === 'all repositories') ? 'Could not search for pull requests'
    : `Could not search ${plural(errors.length, 'repository', 'repositories')}: ${errors.map(({ repository }) => repository).join(', ')}`;
  return (
    <div data-testid="epic-search" className="mb-2 space-y-1 text-[12px] text-muted-foreground empty:hidden [overflow-wrap:anywhere]">
      {state === 'running' ? <p role="status">Looking for pull requests{total > 0 ? `, ${done} of ${total} repositories` : ''}</p> : null}
      {state === 'done' && errors.length > 0 ? (
        <p title={errors.map(({ repository, message }) => `${repository}: ${message}`).join('\n')}>{failed}. <TryAgain onClick={onRetry} /></p>
      ) : null}
      {unsupportedKeys.length > 0 ? <p title={unsupportedKeys.join(', ')}>Overdeck cannot search for {keys}.</p> : null}
    </div>
  );
}

function EpicFacts({ epic, conversations }: { epic: EpicReadResponse; conversations: readonly EpicConversation[] }) {
  const { issueCosts } = useIssueCosts();
  const { formatCost } = useMoneyFormat();
  const costs = [epic.key, ...epicTickets(epic).map((ticket) => ticket.key)].flatMap((key) => issueCosts[key] ?? issueCosts[key.toLowerCase()] ?? []);
  const attached = conversations.filter((row) => row.issueId?.toUpperCase() === epic.key && canLinkConversationToIssue(row)).length;
  const facts: Array<[string, ReactNode]> = [
    ['Tickets', epic.children === 'unsupported' ? 'Not listed' : `Read from ${EPIC_TRACKER_NAMES[epic.tracker]}`],
    ['Attached by you', `${plural(attached, 'conversation')}, ${plural(epic.attached.length, 'pull request')}`],
    ['Cost so far', <span className="font-mono-ui tabular-nums text-signal-cost-foreground">{costs.length > 0 ? formatCost(costs.reduce((sum, cost) => sum + cost, 0)) : '—'}</span>],
  ];
  return (
    <section aria-label="Epic" className="space-y-2">
      <h2 className="text-[15px] font-medium text-foreground">Epic</h2>
      <dl className="rounded-md border border-border bg-card">
        {facts.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-3 border-t border-border px-3 py-[7px] text-[12px] first:border-t-0">
            <dt className="shrink-0 text-muted-foreground">{label}</dt>
            <dd data-testid={label === 'Cost so far' ? 'epic-cost' : undefined} className="min-w-0 text-right text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function EpicContent({ epic, onRetry }: { epic: EpicReadResponse; onRetry: () => void }) {
  const [panel, setPanel] = useState<'found' | 'attach' | null>(null);
  const conversations = useEpicConversations(epic);
  const toggle = (next: 'found' | 'attach') => setPanel(panel === next ? null : next);
  const close = () => setPanel(null);
  const foundOpen = panel === 'found' && epic.foundCount > 0;
  return (
    <>
      <Header epic={epic} conversationCount={conversations.length} />
      {epic.childrenTruncated ? <Notice testId="epic-truncated">Only the first 100 tickets are shown.</Notice> : null}
      <div className="mt-5 grid grid-cols-1 gap-7 @[1000px]:grid-cols-[minmax(0,1fr)_326px]">
        <div className="min-w-0">
          <EpicNext epic={epic} conversations={conversations} />
          <div className="mb-2 mt-6 flex min-h-[30px] flex-wrap items-center gap-2">
            <h2 className="text-[15px] font-medium text-foreground">Work</h2>
            {epic.foundCount > 0 ? (
              <button type="button" aria-expanded={foundOpen} onClick={() => toggle('found')} className={QUIET_BUTTON}>
                {epic.foundCount} found, not confirmed
                {foundOpen ? <ChevronDown aria-hidden className="h-3.5 w-3.5" /> : <ChevronRight aria-hidden className="h-3.5 w-3.5" />}
              </button>
            ) : null}
            <button type="button" aria-expanded={panel === 'attach'} onClick={() => toggle('attach')} className={`${BUTTON} ml-auto border-dashed`}>
              <Plus aria-hidden className="h-3.5 w-3.5" />Attach pull request…
            </button>
          </div>
          <SearchLine epic={epic} onRetry={onRetry} />
          {foundOpen ? <EpicFoundList epic={epic} onClose={close} /> : null}
          {panel === 'attach' ? <EpicAttach epic={epic} onClose={close} /> : null}
          <EpicWorkList epic={epic} conversations={conversations} />
        </div>
        <div className="min-w-0 space-y-6">
          <EpicConversations epic={epic} conversations={conversations} />
          <EpicFacts epic={epic} conversations={conversations} />
        </div>
      </div>
    </>
  );
}

/** The last answer stays on screen: the tracker could not be read, or this page's own read failed. */
function StaleNotice({ epic, error, onRetry }: { epic: EpicReadResponse; error: string | null; onRetry: () => void }) {
  if (!epic.stale && !error) return null;
  const reason = error ? `${epic.key} could not be read: ${withoutPeriod(error)}` : `${EPIC_TRACKER_NAMES[epic.tracker]} could not be read: ${withoutPeriod(epic.staleReason ?? 'it did not answer')}`;
  return <Notice testId="epic-stale">{reason}. This is the answer of {answerTime(epic.readAt)}. <TryAgain onClick={onRetry} /></Notice>;
}

export function EpicPage({ epicKey, onOpenAllWorkspaces }: { epicKey: string; onOpenAllWorkspaces: () => void }) {
  const { query, refresh } = useEpic(epicKey);
  const retry = () => { void refresh(); };
  useEffect(() => { noteEpicOpened(epicKey); }, [epicKey]);
  const { data: epic, error } = query;
  return (
    <div data-testid="epic-page" className="@container h-full w-full overflow-y-auto">
      <div className="mx-auto max-w-[1160px] px-3 py-5 @[720px]:px-8">
        <button type="button" onClick={onOpenAllWorkspaces} className="inline-flex items-center gap-[4px] text-[13px] text-muted-foreground hover:text-foreground">
          <ChevronLeft aria-hidden className="h-3.5 w-3.5" />Workspaces
        </button>
        {epic ? (
          <>
            <StaleNotice epic={epic} error={error?.message ?? null} onRetry={retry} />
            <EpicContent epic={epic} onRetry={retry} />
          </>
        ) : error ? (
          <div role="alert" data-testid="epic-error" className="mt-4 rounded-md border border-border bg-card px-4 py-3.5">
            <h1 className="text-[16px] font-medium text-foreground">{epicKey} could not be shown</h1>
            <p className="mt-1 text-[13px] text-body-foreground [overflow-wrap:anywhere]">{error.message}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={retry} className={BUTTON}>Try again</button>
              <button type="button" onClick={onOpenAllWorkspaces} className={BUTTON}>All workspaces</button>
            </div>
          </div>
        ) : <p role="status" className="mt-4 text-[13px] text-muted-foreground">Reading {epicKey}…</p>}
      </div>
    </div>
  );
}
