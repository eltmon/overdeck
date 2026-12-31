/**
 * The epic's work as one list in groups (PAN-7139). A row follows the width of
 * the list, not of the window: from 560 px the state and Merge stand in columns,
 * narrower they go under the pull requests. A row is a grid, and `EpicFound` and
 * `EpicRowMenu` place their own cells in it.
 */
import { useState, type ReactNode } from 'react';
import type { EpicListedPullRequest, EpicReadResponse, EpicTicket } from '@overdeck/contracts';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';

import type { TicketSignalTone } from '../frame/ticketWorkspaces';
import { openConversationRoute } from '../chat/ConversationMachineBanner';
import { IssuePeek } from '../issue-detail/IssuePeek';
import type { EpicConversation } from '../issue-detail/useIssueConversations';
import { IssueAnchor } from '../issue-link/IssueAnchor';
import { TrackerButton } from '../issue-link/TrackerButton';
import { cn } from '../../lib/utils';
import { EpicFound, EpicRelated } from './EpicFound';
import { epicGroups, shortPr, type EpicEntry, type EpicWorkEntry } from './epicModel';
import { BUTTON, PrLink, StateDot, Tag } from './EpicParts';
import { EpicRowMenu } from './EpicRowMenu';
import { epicStateTone, prForge, prStateText, TONE_TEXT_CLASSES } from './epicText';
import { EpicWaits } from './EpicWaits';
import { useEpicWordOf } from './useEpicWordOf';

const ROW = 'grid grid-cols-[minmax(0,1fr)_auto_32px] items-start gap-x-2 gap-y-1 border-t border-border py-2.5 pl-3.5 pr-2 text-[13px] @[560px]/work:grid-cols-[minmax(0,1fr)_156px_100px_26px] @[560px]/work:gap-x-2.5';
const TITLE_CELL = 'col-span-2 col-start-1 row-start-1 min-w-0 @[560px]/work:col-span-1';
const LINES_CELL = 'col-span-full row-start-2 min-w-0 space-y-[2px]';
const STATE_CELL = 'col-start-1 row-start-3 flex min-w-0 items-baseline gap-[6px] text-[12px] @[560px]/work:col-start-2 @[560px]/work:row-start-1';
const ACTION_CELL = 'col-span-2 col-start-2 row-start-3 flex justify-end @[560px]/work:col-span-1 @[560px]/work:col-start-3 @[560px]/work:row-start-1';
const TITLE = 'flex min-w-0 max-w-full flex-wrap items-baseline gap-x-2 text-left font-medium text-foreground @[560px]/work:flex-nowrap';
const TITLE_TEXT = 'min-w-0 [overflow-wrap:anywhere]';

function State({ tone, hollow, children }: { tone: TicketSignalTone; hollow?: boolean; children: ReactNode }) {
  return (
    <div className={cn(STATE_CELL, TONE_TEXT_CLASSES[tone])}>
      <StateDot tone={tone} hollow={hollow} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

function PullRequestLine({ epic, pr }: { epic: EpicReadResponse; pr: EpicListedPullRequest }) {
  return (
    <div data-testid={`epic-pr-${shortPr(pr)}`} className="flex min-w-0 flex-wrap items-center gap-x-2 text-[12px] text-muted-foreground">
      <PrLink pr={pr} />
      <span>{prStateText(pr)}</span>
      {pr.state === 'open' ? <EpicWaits epic={epic} pullRequest={pr} /> : null}
    </div>
  );
}

/** A link to the issue, or to its tracker page when no project here owns it. */
function TicketTitle({ ticket }: { ticket: EpicTicket }) {
  const className = cn(TITLE, 'group');
  const content = (
    <>
      <span className="shrink-0 font-mono-ui text-[12px] font-normal text-muted-foreground">{ticket.key}</span>
      <span className={cn(TITLE_TEXT, 'group-hover:underline')}>{ticket.title}</span>
      {ticket.optional ? <Tag>Optional</Tag> : null}
    </>
  );
  return ticket.projectKey
    ? <IssueAnchor issueId={ticket.key} trackerUrl={ticket.url} className={className}>{content}</IssueAnchor>
    : <a href={ticket.url} target="_blank" rel="noopener noreferrer" className={className}>{content}</a>;
}

function WorkRow({ epic, entry }: { epic: EpicReadResponse; entry: EpicWorkEntry }) {
  const ticket = entry.type === 'ticket' ? entry.ticket : null;
  const ready = entry.pullRequests.find((pr) => pr.ready);
  const { tone, hollow } = epicStateTone({ ...entry, agentLive: ticket?.agentLive === true });
  return (
    <li data-testid={`epic-row-${entry.id}`} className={ROW}>
      <div className={TITLE_CELL}>
        {ticket ? (
          <div className="flex min-w-0 items-start gap-1.5">
            <IssuePeek issueId={ticket.key}>
              <TicketTitle ticket={ticket} />
            </IssuePeek>
            <TrackerButton issueId={ticket.key} url={ticket.url} className="-my-[3px]" />
          </div>
        ) : (
          <div className={TITLE}>
            <span className={TITLE_TEXT}>{entry.pullRequests[0]?.title ?? entry.id}</span>
            <Tag>No ticket</Tag>
          </div>
        )}
      </div>
      <div className={LINES_CELL}>
        {entry.pullRequests.map((pr) => <PullRequestLine key={pr.url} epic={epic} pr={pr} />)}
        {ticket && ticket.pullRequests.length + ticket.found.length === 0 ? <p className="text-[12px] text-muted-foreground">No pull request yet</p> : null}
        {ticket?.pullRequestsIncomplete ? <p className="text-[12px] text-muted-foreground">One of its repositories could not be read.</p> : null}
      </div>
      <State tone={tone} hollow={hollow}>{entry.stateText}</State>
      <div className={ACTION_CELL}>
        {ready ? (
          <a href={ready.url} target="_blank" rel="noopener noreferrer" aria-label={`Merge ${shortPr(ready)} on ${prForge(ready.url)}`} className={BUTTON}>
            Merge<ExternalLink aria-hidden className="h-3 w-3" />
          </a>
        ) : null}
      </div>
      <EpicRowMenu epic={epic} entry={entry} />
      {ticket ? <EpicFound epic={epic} ticket={ticket} /> : null}
    </li>
  );
}

function ConversationRow({ conversation }: { conversation: EpicConversation }) {
  const question = conversation.pendingAskUserQuestion?.questions[0]?.question;
  return (
    <li data-testid={`epic-asks-${conversation.name}`} className={ROW}>
      <div className={TITLE_CELL}>
        <div className={TITLE}><span className={TITLE_TEXT}>{conversation.title ?? conversation.name}</span><Tag>Conversation</Tag></div>
      </div>
      {question ? <p className={cn(LINES_CELL, 'text-[12px] text-muted-foreground [overflow-wrap:anywhere]')}>It asks: "{question}"</p> : null}
      <State tone="warning">{conversation.asks}</State>
      <div className={ACTION_CELL}>
        <button type="button" onClick={() => openConversationRoute(conversation.name)} aria-label={`Open ${conversation.title ?? conversation.name}`} className={BUTTON}>Open</button>
      </div>
    </li>
  );
}

/** The keys behind the closed Finished group. */
function finishedNames(entries: readonly EpicEntry[]): string {
  return entries.map((entry) => (entry.type === 'ticket' && entry.ticket.replaced ? `${entry.id} (replaced)` : entry.id)).join(', ');
}

const HEADER = 'list-group-bar flex w-full items-center gap-2 px-3.5 py-2 text-left text-[12px] font-medium text-foreground';

export function EpicWorkList({ epic, conversations }: { epic: EpicReadResponse; conversations: readonly EpicConversation[] }) {
  const [finishedOpen, setFinishedOpen] = useState(false);
  const groups = epicGroups(epic, conversations, useEpicWordOf());
  if (groups.length === 0) return null;
  return (
    <div data-testid="epic-work" className="@container/work overflow-hidden rounded-md border border-border bg-card">
      {groups.map(({ id, label, entries }) => {
        const open = id !== 'finished' || finishedOpen;
        const count = <span className="font-normal text-muted-foreground">{entries.length}</span>;
        return (
          <section key={id} data-testid={`epic-group-${id}`} className="border-t border-border first:border-t-0">
            {id === 'finished' ? (
              <h3>
                <button type="button" aria-expanded={open} onClick={() => setFinishedOpen(!finishedOpen)} className={HEADER}>
                  {open ? <ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0" />}
                  <span className="shrink-0">{label}</span>{count}
                  {open ? null : <span className="ml-auto min-w-0 truncate font-normal text-muted-foreground">{finishedNames(entries)}</span>}
                </button>
              </h3>
            ) : <h3 className={HEADER}>{label} {count}</h3>}
            {open ? (
              <ul>
                {entries.map((entry) => (entry.type === 'conversation'
                  ? <ConversationRow key={`conversation ${entry.id}`} conversation={entry.conversation} />
                  : <WorkRow key={entry.type === 'ticket' ? entry.id : `loose ${entry.attached.id}`} epic={epic} entry={entry} />))}
              </ul>
            ) : null}
          </section>
        );
      })}
      <EpicRelated epic={epic} />
    </div>
  );
}
