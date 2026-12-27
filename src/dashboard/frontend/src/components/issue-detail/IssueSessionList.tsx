/**
 * PAN-7324: everyone who worked on the issue, above the open transcript: who
 * wrote the work, then the other agents, then the other conversations, each with what it did. One click opens a row,
 * also when the conversation belongs to another issue. A single agent has no
 * list, because the header below already names it.
 */
import { agentDisplayName, isEndedAgent, sortIssueAgents, type SessionAgent } from '../../lib/agentConversation';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { cn } from '../../lib/utils';
import { SESSION_TONE_TEXT, type SessionActivityTone, type SessionActivityWords } from '../../lib/sessionActivityWords';
import { useSessionActivityWords } from '../../lib/useSessionActivityWords';
import type { ActivitySection } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { toSessionNode } from '../issue-view/useIssueView';
import { issueConversationName, issueWorkText, wroteIssue, type IssueConversation } from './useIssueConversations';

/** `working` is known here for conversations only; an agent's own section says what it does. */
interface Row { id: string; name: string; detail: string; wrote: boolean; live: boolean; working: boolean; startedAt: string | null }

function rowsOf(agents: readonly SessionAgent[], conversations: readonly IssueConversation[]): Row[] {
  const textOf = (row: IssueConversation | undefined) => row?.issueWork && issueWorkText(row.issueWork);
  const ids = new Set(agents.map((agent) => agent.id));
  const rows = [
    ...sortIssueAgents(agents).map((agent) => ({ agent, own: conversations.find((row) => row.tmuxSession === agent.id) })).map(({ agent, own }) => ({
      id: agent.id, name: agentDisplayName(agent), detail: textOf(own) || agent.id, wrote: own !== undefined && wroteIssue(own),
      live: !isEndedAgent(agent), working: false, startedAt: agent.startedAt ?? null,
    })),
    ...conversations.filter((row) => !ids.has(row.tmuxSession)).map((row) => ({
      id: row.name, name: issueConversationName(row), detail: textOf(row) || 'Linked to this issue', wrote: wroteIssue(row),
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

interface RowProps { row: Row; selected: boolean; now: Date; onSelect: (id: string) => void }

function SessionRow({ row, words, selected, now, onSelect }: RowProps & { words: SessionActivityWords }) {
  return (
    <li>
      <button
        type="button"
        data-testid={`issue-session-${row.id}`}
        aria-current={selected ? 'true' : undefined}
        onClick={() => onSelect(row.id)}
        className={cn('list-row flex w-full items-center gap-[8px] px-[20px] py-[6px] text-left text-[12px]', selected && 'bg-accent')}
      >
        <span aria-hidden data-tone={words.tone} className={cn('h-[6px] w-[6px] shrink-0 rounded-full', DOT_CLASS[words.tone])} />
        <span className="max-w-[45%] shrink-0 truncate font-medium text-foreground">{row.name}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={row.detail}>{row.detail}</span>
        <span className="shrink-0 text-muted-foreground"><span className={SESSION_TONE_TEXT[words.tone]}>{words.text}</span>{row.startedAt ? ` · started ${formatRelativeTime(row.startedAt, now)}` : ''}</span>
      </button>
    </li>
  );
}

/** An agent the server reported a section for: the same words as its row in the left column (PAN-7454). */
function AgentSessionRow({ section, issueId, ...row }: RowProps & { section: ActivitySection; issueId: string }) {
  return <SessionRow {...row} words={useSessionActivityWords(toSessionNode(section), issueId)} />;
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
  const rows = rowsOf(agents, conversations);
  if (rows.length === 0 || (rows.length === 1 && agents.length === 1)) return null;
  const now = new Date();
  const sectionById = new Map(sections.map((section) => [section.sessionId, section]));
  return (
    <ul data-section="IssueSessionList" data-testid="issue-session-list" aria-label="Who worked on this issue" className="max-h-[152px] shrink-0 overflow-y-auto border-b border-border">
      {rows.map((row) => {
        const section = sectionById.get(row.id);
        const props = { row, selected: row.id === selectedId, now, onSelect };
        return section
          ? <AgentSessionRow key={row.id} {...props} section={section} issueId={issueId} />
          : <SessionRow key={row.id} {...props} words={{ text: row.live ? 'open' : 'ended', tone: row.working ? 'live' : 'quiet' }} />;
      })}
    </ul>
  );
}
