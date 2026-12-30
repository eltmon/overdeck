/**
 * PAN-3090 — narrative feed for the simple issue page.
 *
 * Renders the selected agent's transcript the way the simple persona needs it:
 * the machine kickoff prompt is a one-line system entry (raw text behind a
 * disclosure), assistant messages are prose clamped at a preview length with
 * "Read more", tool calls are quiet one-line actions, and a live row carries
 * the single state color (amber = waiting on the human, blue = working).
 *
 * Data comes from the same conversation-messages cache the operator
 * transcript uses — the stream for harnesses that push, the 2s HTTP poll for
 * claude-code agent sessions — via the shared agentToConversation projection.
 * Copy comes from SIMPLE_STRINGS; no internal jargon (copy-lint enforced).
 */
import { useMemo } from 'react';
import type { AgentSnapshot } from '@overdeck/contracts';
import type { Issue } from '../../types';
import { agentToConversation, isEndedAgent } from '../../lib/agentConversation';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import type { NeedsYouReason, UserFacingState } from '../../lib/simple/userFacingState';
import { cn } from '../../lib/utils';
import { FeedRow, LiveRow, useStickToEnd, useWorkStory } from '../issue-view/WorkStory';
import { INSET_RING } from './parts';

const S = SIMPLE_STRINGS.issue;

interface SimpleActivityFeedProps {
  issue: Issue;
  agents: readonly AgentSnapshot[];
  /** The resolved agent to show (the page renders the empty state when there is none). */
  agent: AgentSnapshot;
  onSelectAgent: (agentId: string) => void;
  state: UserFacingState;
  /** Why it needs you — decides what the paused live row says. */
  needsYouReason?: NeedsYouReason | null;
}

export function SimpleActivityFeed({ issue, agents, agent, onSelectAgent, state, needsYouReason }: SimpleActivityFeedProps) {
  const conversation = useMemo(() => agentToConversation(agent), [agent]);
  const { entries, messages, workLog } = useWorkStory(conversation, agent.id, issue.title);
  const live = !isEndedAgent(agent);
  const stick = useStickToEnd(entries.length);

  const running = live && (agent.status === 'running' || agent.status === 'starting');
  const waiting = state === 'needs-you';

  return (
    <div>
      <div className="flex items-baseline gap-2.5">
        <h2 className="text-sm font-medium">{S.feedTitle}</h2>
        {waiting ? (
          <span className="flex items-center gap-1.5 text-[11px] text-warning-foreground">
            <span className="h-1.5 w-1.5 rounded-full bg-warning" /> {S.waitingOnYou}
          </span>
        ) : running ? (
          <span className="flex items-center gap-1.5 text-[11px] text-info-foreground">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-info" /> {S.liveLabel}
          </span>
        ) : null}
        <span className="ml-auto text-[11px] text-muted-foreground">
          {roleLabel(agent.role)} agent · <span className="font-mono">{agent.id.replace(/^agent-/, '')}</span>
        </span>
      </div>

      {agents.length > 1 && (
        <div className="mt-2 inline-flex overflow-hidden rounded-lg border border-input">
          {agents.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              aria-pressed={candidate.id === agent.id}
              onClick={() => onSelectAgent(candidate.id)}
              className={cn(
                'px-3 py-1.5 text-xs font-medium transition-colors first:rounded-l-lg last:rounded-r-lg',
                INSET_RING,
                candidate.id === agent.id ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {roleLabel(candidate.role)}
            </button>
          ))}
        </div>
      )}

      <div
        {...stick}
        className="mt-2.5 max-h-[470px] overflow-y-auto border-t border-border"
      >
        {entries.map((entry) => (
          <FeedRow key={entry.id} entry={entry} />
        ))}
        <LiveRow state={state} needsYouReason={needsYouReason} running={running} messages={messages} workLog={workLog} />
      </div>
    </div>
  );
}

function roleLabel(role: string | null | undefined): string {
  if (!role) return 'Agent';
  return `${role[0]!.toUpperCase()}${role.slice(1)}`;
}
