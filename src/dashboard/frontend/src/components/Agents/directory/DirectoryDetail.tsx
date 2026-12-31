/**
 * Right pane of the Agents Directory (PAN-3920 W7, FR-5): the entry header,
 * the line with its issue and its starter, and its transcript (D8) with the composer policy of
 * D9. Workers get a "Message worker" button that reveals the shared tell
 * composer instead of a conversation composer. A task at an external A2A agent
 * has its report there (PAN-8205).
 */
import { useCallback, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { DirectoryEntry } from '@overdeck/contracts';

import { formatRelativeTime } from '../../../lib/formatRelativeTime';
import { useDerivedIssueState } from '../../../lib/store';
import { useSharedTick } from '../../../lib/useSharedTick';
import { formatEffortLabel } from '../../chat/effortChip';
import { conversationMessagesQueryKey } from '../../chat/useConversationMessagesStream';
import { TellComposer } from '../../issue-view/TellComposer';
import { delegationParts } from './delegation-text';
import { DelegationReport } from './DelegationReport';
import { DirectoryIssueLine } from './DirectoryIssueLine';
import { DirectoryStateBadge } from './DirectoryStateBadge';
import { displayStateOf, externalSourceLabel, hoursSince, known } from './directory-state';
import { agentSubagentTranscriptQueryKey, DirectoryTranscript } from './DirectoryTranscript';
import { isLiveState } from './directory-tree';
import { Money } from '../../shared/Money';
import { UsageGateway } from './gateway-usage';

/**
 * Cost for kinds the list does not price (D-cost): the transcript's
 * `totalCost`, read from the cache the transcript pane already fills (the
 * agent transcript ConversationPanel loads, or the agent-subagent transcript
 * DirectoryTranscript fetches) — never a second transcript fetch and no
 * second observer on that query.
 */
function useTranscriptCost(entry: DirectoryEntry): number | null {
  const queryClient = useQueryClient();
  // A gateway entry's transcript holds a cost of 0 that means nothing (PAN-8204).
  const ref = entry.costUsd === null && !entry.gatewayUsage ? entry.transcript : null;
  const agentId = ref?.route === 'agent' || ref?.route === 'agent-subagent' ? ref.agentId : null;
  const subagentId = ref?.route === 'agent-subagent' ? ref.subagentId : null;
  const read = useCallback((): number | null => {
    if (!agentId) return null;
    const data = queryClient.getQueryData(subagentId
      ? agentSubagentTranscriptQueryKey(agentId, subagentId)
      : conversationMessagesQueryKey(agentId));
    const total = (data as { totalCost?: unknown } | null | undefined)?.totalCost;
    return typeof total === 'number' && total > 0 ? total : null;
  }, [agentId, subagentId, queryClient]);
  const subscribe = useCallback((onChange: () => void) => queryClient.getQueryCache().subscribe(onChange), [queryClient]);
  const transcriptCost = useSyncExternalStore(subscribe, read, read);
  return entry.costUsd ?? transcriptCost;
}

interface DirectoryDetailProps {
  entry: DirectoryEntry | null;
  entriesById: ReadonlyMap<string, DirectoryEntry>;
  onSelectEntry: (entryId: string) => void;
  /** Another line below the name. */
  note?: ReactNode;
}

export function DirectoryDetail({ entry, entriesById, onSelectEntry, note }: DirectoryDetailProps) {
  if (!entry) {
    return <div className="flex h-full items-center justify-center text-[12px] text-muted-foreground">Select an agent to see its transcript.</div>;
  }
  return <DirectoryDetailBody key={entry.id} entry={entry} entriesById={entriesById} onSelectEntry={onSelectEntry} note={note} />;
}

function DirectoryDetailBody({ entry, entriesById, onSelectEntry, note }: { entry: DirectoryEntry } & Omit<DirectoryDetailProps, 'entry'>) {
  const now = useSharedTick();
  const cost = useTranscriptCost(entry);
  const [tellOpen, setTellOpen] = useState(false);
  const parent = entry.parentId ? entriesById.get(entry.parentId) : undefined;
  const isWorker = entry.role === 'worker' && entry.kind === 'agent' && entry.source === 'overdeck';
  const attention = useDerivedIssueState(entry.issueId)?.attention;
  const state = displayStateOf(entry, attention);
  const delegated = delegationParts(entry, now);
  const runtime = entry.delegation?.agent ?? [known(entry.harness), known(entry.model), formatEffortLabel(entry.effort, entry.effortSource)].filter(Boolean).join(' · ');

  return (
    <div className="flex h-full min-h-0 flex-col @container/detail" data-component="directory-detail">
      <header className="shrink-0 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="min-w-0 flex-1 truncate text-[14px] font-medium text-foreground" title={entry.label}>{entry.label}</h2>
          <DirectoryStateBadge state={state} stuckHours={hoursSince(entry.lastActivityAt, now)} />
        </div>
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
          <span className="font-mono-ui">{entry.id}</span>
          {runtime && <span className="min-w-0 font-mono-ui [overflow-wrap:anywhere]">· {runtime}</span>}
          {entry.startedAt && <span>· started {formatRelativeTime(entry.startedAt, now)}</span>}
          {entry.lastActivityAt && <span>· active {formatRelativeTime(entry.lastActivityAt, now)}</span>}
          {entry.gatewayUsage && <span>· <UsageGateway usage={entry.gatewayUsage} /></span>}
          {delegated && <span>· cost unknown</span>}
          {cost !== null && !entry.gatewayUsage && <span className="font-mono-ui tabular-nums text-signal-cost">· <Money usd={cost} /></span>}
        </div>
        {delegated && (
          <p data-component="delegation-line" className="mt-1 text-[12px] text-foreground [overflow-wrap:anywhere]">
            <span role="status">{delegated.state}</span>{delegated.rest}
          </p>
        )}
        {entry.kind === 'external' && !delegated && (
          <p className="mt-1 text-[11px] text-muted-foreground" data-component="directory-external-note">
            Launched outside Overdeck as {externalSourceLabel(entry.source)}. Read-only: Overdeck shows it but cannot message, stop or restart it.
          </p>
        )}
        {note}
        {isWorker && (
          <div className="mt-2">
            <button
              type="button"
              aria-expanded={tellOpen}
              onClick={() => setTellOpen((open) => !open)}
              className="text-[12px] font-medium text-primary hover:underline"
            >
              Message worker
            </button>
            {tellOpen && <TellComposer agentId={entry.id} isEffectivelyLive={isLiveState(entry.state)} />}
          </div>
        )}
      </header>
      <DirectoryIssueLine entry={entry} parent={parent} onSelectEntry={onSelectEntry} />
      <div className="flex min-h-0 flex-1 flex-col">
        {delegated ? <DelegationReport entry={entry} /> : <DirectoryTranscript entry={entry} onSelectEntry={onSelectEntry} />}
      </div>
    </div>
  );
}
