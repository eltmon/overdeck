/**
 * PAN-7324: everyone who worked on the issue, above the open transcript: who
 * wrote the work, then the other agents, then the other conversations, each with what it did. One click opens a row,
 * also when the conversation belongs to another issue. A single agent has no
 * list, because the header below already names it.
 *
 * PAN-8029: a conversation that only ran in a checkout of the issue is listed too.
 * The bar under the list links another conversation to the issue.
 *
 * PAN-8031: an agent's row names its harness and model, and a live one says when it was last active.
 */
import { useState } from 'react';
import { Link2 } from 'lucide-react';

import { agentDisplayName, isEndedAgent, sortIssueAgents, type SessionAgent } from '../../lib/agentConversation';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { cn } from '../../lib/utils';
import { SESSION_TONE_TEXT, type SessionActivityTone, type SessionActivityWords } from '../../lib/sessionActivityWords';
import { useLastActive } from '../../lib/useLastActive';
import { useSessionActivityWords } from '../../lib/useSessionActivityWords';
import type { ActivitySection } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { toSessionNode } from '../issue-view/useIssueView';
import { LinkConversationPanel } from '../workspace/LinkConversationPanel';
import { machineOf, metaLine } from './conversationMeta';
import { issueConversationName, issueWorkText, wroteIssue, type IssueConversation } from './useIssueConversations';

/** `working` is known here for conversations only; an agent's own section says what it does. Only an agent has `lastActivity`. */
interface Row { id: string; name: string; detail: string; meta: string; wrote: boolean; live: boolean; working: boolean; startedAt: string | null; lastActivity?: string | null }

/** Why the conversation is on the issue. */
function reasonOf(row: IssueConversation, issueId: string): string {
  if (row.origin === 'linked') return `On ${machineOf(row)} · names ${issueId}`;
  if (row.checkout !== undefined) return row.checkout ? `Ran in the ${row.checkout} checkout` : 'Started in this workspace';
  return (row.issueWork && issueWorkText(row.issueWork)) || 'Linked to this issue';
}

function rowsOf(agents: readonly SessionAgent[], conversations: readonly IssueConversation[], issueId: string): Row[] {
  const ids = new Set(agents.map((agent) => agent.id));
  const rows = [
    ...sortIssueAgents(agents).map((agent) => ({ agent, own: conversations.find((row) => row.tmuxSession === agent.id) })).map(({ agent, own }) => ({
      id: agent.id, name: agentDisplayName(agent), detail: (own?.issueWork && issueWorkText(own.issueWork)) || agent.id, meta: metaLine({ harness: agent.harness ?? agent.runtime, model: agent.model }), wrote: own !== undefined && wroteIssue(own),
      live: !isEndedAgent(agent), working: false, startedAt: agent.startedAt ?? null, lastActivity: agent.lastActivity ?? null,
    })),
    ...conversations.filter((row) => !ids.has(row.tmuxSession)).map((row) => ({
      id: row.name, name: issueConversationName(row), detail: reasonOf(row, issueId), meta: metaLine(row), wrote: wroteIssue(row),
      live: row.sessionAlive, working: row.sessionAlive && row.isWorking === true, startedAt: row.createdAt,
    })),
  ];
  return [...rows.filter((row) => row.wrote), ...rows.filter((row) => !row.wrote)];
}

const DOT_CLASS: Record<SessionActivityTone, string> = {
  quiet: 'bg-muted-foreground',
  live: 'bg-info motion-safe:animate-pulse',
  waiting: 'bg-warning',
  attention: 'bg-destructive',
};

/** A live agent's last activity, with its start as the title; its start while no activity is known. */
function LastActiveTime({ row, started }: { row: Row; started: string }) {
  const active = useLastActive(row.id, row.lastActivity);
  const text = active ?? started;
  return text ? <span title={active && started ? started : undefined}> · {text}</span> : null;
}

interface RowProps { row: Row; selected: boolean; now: Date; onSelect: (id: string) => void }

function SessionRow({ row, words, selected, now, onSelect }: RowProps & { words: SessionActivityWords }) {
  const started = row.startedAt ? `started ${formatRelativeTime(row.startedAt, now)}` : '';
  return (
    <li>
      <button
        type="button"
        data-testid={`issue-session-${row.id}`}
        aria-current={selected ? 'true' : undefined}
        onClick={() => onSelect(row.id)}
        className={cn('list-row flex w-full flex-wrap items-center gap-x-[8px] px-[20px] py-[6px] text-left text-[12px]', selected && 'bg-accent')}
      >
        <span aria-hidden data-tone={words.tone} className={cn('h-[6px] w-[6px] shrink-0 rounded-full', DOT_CLASS[words.tone])} />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground @[640px]:max-w-[45%] @[640px]:flex-none">{row.name}</span>
        {/* Under the name where the list is narrow, else beside it. */}
        <span className="order-last flex min-w-0 basis-full gap-[4px] overflow-hidden pl-[14px] text-muted-foreground @[640px]:order-none @[640px]:flex-1 @[640px]:basis-0 @[640px]:pl-0">
          <span className="min-w-0 truncate" title={row.detail}>{row.detail}</span>
          {row.meta ? <span className="shrink-0">· {row.meta}</span> : null}
        </span>
        <span className="shrink-0 text-muted-foreground"><span className={SESSION_TONE_TEXT[words.tone]}>{words.text}</span>{row.live && row.lastActivity !== undefined
          ? <LastActiveTime row={row} started={started} />
          : started && ` · ${started}`}</span>
      </button>
    </li>
  );
}

/** An agent the server reported a section for: the same words as its row in the left column (PAN-7454). */
function AgentSessionRow({ section, issueId, row, ...props }: RowProps & { section: ActivitySection; issueId: string }) {
  return <SessionRow {...props} row={{ ...row, live: row.live && section.presence !== 'ended' }} words={useSessionActivityWords(toSessionNode(section), issueId)} />;
}

/** `conversations` holds the agents' own rows too: they say what each agent did. */
export function IssueSessionList({ issueId, sections = [], agents, conversations, selectedId, onSelect }: {
  issueId: string;
  /** What `useActivityQuery(issueId)` holds; a row without a section says only open or ended. */
  sections?: readonly ActivitySection[] | undefined;
  agents: readonly SessionAgent[];
  conversations: readonly IssueConversation[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const [linking, setLinking] = useState(false);
  const rows = rowsOf(agents, conversations, issueId);
  const listed = rows.length > 1 || (rows.length === 1 && agents.length === 0);
  const now = new Date();
  const sectionById = new Map(sections.map((section) => [section.sessionId, section]));
  return (
    <div className="@container shrink-0 border-b border-border">
      {listed ? (
        <ul data-section="IssueSessionList" data-testid="issue-session-list" aria-label="Who worked on this issue" className="max-h-[152px] overflow-y-auto">
          {rows.map((row) => {
            const section = sectionById.get(row.id);
            const props = { row, selected: row.id === selectedId, now, onSelect };
            return section
              ? <AgentSessionRow key={row.id} {...props} section={section} issueId={issueId} />
              : <SessionRow key={row.id} {...props} words={{ text: row.live ? 'open' : 'ended', tone: row.working ? 'live' : 'quiet' }} />;
          })}
        </ul>
      ) : null}
      <div className="flex px-[20px] py-[4px]">
        <button
          type="button"
          data-testid="ticket-link-conversation"
          aria-expanded={linking}
          onClick={() => setLinking(!linking)}
          className="inline-flex items-center gap-[6px] text-[12px] text-muted-foreground hover:text-foreground"
        >
          <Link2 aria-hidden className="h-3.5 w-3.5" />Link a conversation
        </button>
      </div>
      {linking ? (
        <div className="max-h-[50vh] overflow-y-auto px-[20px] pb-[12px]">
          <LinkConversationPanel issueId={issueId} onClose={() => setLinking(false)} />
        </div>
      ) : null}
    </div>
  );
}
