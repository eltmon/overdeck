/**
 * PAN-7324: everyone who worked on the issue, above the open transcript: its
 * agents, then the conversations, each with what it did. One click opens a row,
 * also when the conversation belongs to another issue. A single agent has no
 * list, because the header below already names it.
 */
import { agentDisplayName, isEndedAgent, sortIssueAgents, type SessionAgent } from '../../lib/agentConversation';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { cn } from '../../lib/utils';
import { issueWorkText, type IssueConversation } from './useIssueConversations';

interface Row { id: string; name: string; detail: string; live: boolean; working: boolean; startedAt: string | null }

function rowsOf(agents: readonly SessionAgent[], conversations: readonly IssueConversation[]): Row[] {
  return [
    ...sortIssueAgents(agents).map((agent) => ({
      id: agent.id, name: agentDisplayName(agent), detail: agent.id,
      live: !isEndedAgent(agent), working: !isEndedAgent(agent), startedAt: agent.startedAt ?? null,
    })),
    ...conversations.map((row) => ({
      id: row.name, name: row.title || row.name, detail: (row.issueWork && issueWorkText(row.issueWork)) || 'Linked to this issue',
      live: row.sessionAlive, working: row.sessionAlive && row.isWorking === true, startedAt: row.createdAt,
    })),
  ];
}

export function IssueSessionList({ agents, conversations, selectedId, onSelect }: {
  agents: readonly SessionAgent[];
  conversations: readonly IssueConversation[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const rows = rowsOf(agents, conversations);
  if (rows.length === 0 || (rows.length === 1 && conversations.length === 0)) return null;
  const now = new Date();
  return (
    <ul data-section="IssueSessionList" data-testid="issue-session-list" aria-label="Who worked on this issue" className="max-h-[152px] shrink-0 overflow-y-auto border-b border-border">
      {rows.map((row) => (
        <li key={row.id}>
          <button
            type="button"
            data-testid={`issue-session-${row.id}`}
            aria-current={row.id === selectedId ? 'true' : undefined}
            onClick={() => onSelect(row.id)}
            className={cn('list-row flex w-full items-center gap-[8px] px-[20px] py-[6px] text-left text-[12px]', row.id === selectedId && 'bg-accent')}
          >
            <span aria-hidden className={cn('h-[6px] w-[6px] shrink-0 rounded-full', row.working ? 'bg-info' : 'bg-muted-foreground')} />
            <span className="max-w-[45%] shrink-0 truncate font-medium text-foreground">{row.name}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={row.detail}>{row.detail}</span>
            <span className="shrink-0 text-muted-foreground">{row.live ? 'open' : 'ended'}{row.startedAt ? ` · started ${formatRelativeTime(row.startedAt, now)}` : ''}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
