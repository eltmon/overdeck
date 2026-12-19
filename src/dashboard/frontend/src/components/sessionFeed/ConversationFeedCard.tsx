import { HARNESS_BRANDS, HarnessLogo } from '../shared/branding';
import { FeedBadge, FeedRow } from '../activityFeed/FeedRow';
import type { ConversationSessionFeedEntry } from './types';
import type { Harness } from '../Settings/types';

interface ConversationFeedCardProps {
  entry: ConversationSessionFeedEntry;
  onSelect: (entryId: string) => void;
  now?: Date;
}

const STATUS_DOT_COLORS: Record<ConversationSessionFeedEntry['agentState'], string> = {
  active: 'bg-info', // v1.2: blue = machine working
  waiting: 'bg-warning',
  idle: 'bg-state-waiting',
};

const TIMESTAMP_LABELS: Record<ConversationSessionFeedEntry['timestampLabel'], string> = { started: 'Started', ended: 'Ended' };

const AGENT_LABELS: Record<string, string> = {
  claude_code: 'Claude Code',
  pi: 'Pi',
  ohmypi: 'oh-my-pi',
  codex: 'Codex',
  kimi_code: 'Kimi Code',
  acp: 'Kimi',
  prime_agent: 'Prime Agent',
  unknown: 'Unknown',
};

/** Feed labels that differ from the harness brand; every other harness uses its brand label. */
const FEED_LABEL_BY_HARNESS: Partial<Record<Harness, string>> = {
  pi: 'Pi',
  ohmypi: 'Oh My Pi',
  acp: 'Kimi',
};

/** A conversation's lifecycle fact (PAN-4301): when it started or ended. A click opens it. */
export function ConversationFeedCard({ entry, onSelect, now = new Date() }: ConversationFeedCardProps) {
  // OpenCode and Grok Build share the ACP feed kind, so a known harness names the row (PAN-5078).
  const agentLabel = entry.harness
    ? FEED_LABEL_BY_HARNESS[entry.harness] ?? HARNESS_BRANDS[entry.harness].label
    : AGENT_LABELS[entry.agent] ?? entry.agent;
  const harness = entry.harness ?? harnessForFeedAgent(entry.agent);

  return (
    <FeedRow
      testId="conversation-feed-row"
      onOpen={() => onSelect(entry.id)}
      title={entry.lastMessageSnippet}
      icon={
        <span data-testid="conversation-feed-agent-icon" className="flex h-4 w-4 shrink-0 items-center justify-center self-center">
          <HarnessLogo harness={harness} className="h-3.5 w-3.5" />
        </span>
      }
      badge={<FeedBadge label={TIMESTAMP_LABELS[entry.timestampLabel]} signal="neutral" />}
      at={entry.timestamp}
      now={now}
      note={
        <span className="flex flex-wrap items-center gap-x-2">
          <span
            data-testid="conversation-feed-status-dot"
            data-state={entry.agentState}
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT_COLORS[entry.agentState]}`}
          />
          <span>{agentLabel}</span>
          {entry.messageCount !== undefined && <span><span>{entry.messageCount}</span> {entry.messageCount === 1 ? 'message' : 'messages'}</span>}
          {entry.threadLabel && entry.threadIsPrimary === false && <span>{entry.threadLabel}</span>}
        </span>
      }
    />
  );
}

function harnessForFeedAgent(agent: string): Harness {
  if (agent === 'pi') return 'pi';
  if (agent === 'ohmypi') return 'ohmypi';
  if (agent === 'codex') return 'codex';
  if (agent === 'acp') return 'acp';
  if (agent === 'kimi_code' || agent === 'kimi-code') return 'kimi-code';
  if (agent === 'prime_agent' || agent === 'prime-agent') return 'prime-agent';
  return 'claude-code';
}
