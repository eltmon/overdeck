/** The newest chats as rows, for Home and a project's page (PAN-7945): one row for each thread, with what is newest in it. */
import { connectionBreakText } from '@overdeck/contracts';
import type { Conversation } from '../CommandDeck/ConversationList';
import { resolveConversationStatus, type ConversationStatus } from '../CommandDeck/conversationStatus';
import { buildConversationTree } from '../CommandDeck/conversation-tree';
import { ConversationProviderTag } from '../CommandDeck/ConversationProviderTag';
import { isOfflineLinked } from '../CommandDeck/LinkedConversationRow';
import { conversationProjectRef, NO_PROJECT_KEY } from '../CommandDeck/projectsData';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { conversationRouteKey } from '../../lib/linkedConversation';
import { localSession, useConnectionBreak, useConnectionBreakFeed } from '../../lib/useConnectionBreak';
import { recencyAt } from './conversationGroups';
import type { ConversationRow } from './mobileConversationList';
import type { MobileProject } from './mobileProjects';
import { PhoneStatus, type PhoneStatusKind } from './PhoneAppearance';
import { PhoneRow } from './PhonePrimitives';

export interface PhoneThread {
  readonly conversation: ConversationRow;
  /** The newest activity in the thread. */
  readonly at: string;
}

/** The newest `limit` threads; archived chats are left out. */
export function newestThreads(rows: readonly ConversationRow[], limit: number): PhoneThread[] {
  const live = rows.filter(({ archivedAt }) => archivedAt == null).sort((a, b) => recencyAt(b).localeCompare(recencyAt(a)));
  return buildConversationTree(live).slice(0, limit).map(({ conv, descendants }) => ({
    conversation: conv,
    at: descendants.map((node) => recencyAt(node.conv)).concat(recencyAt(conv)).sort().at(-1)!,
  }));
}

const STATUS: Partial<Record<ConversationStatus['kind'], PhoneStatusKind>> = {
  live: 'running', 'needs-you': 'waiting', limited: 'waiting', stuck: 'waiting', error: 'failed',
};
const QUIET: Partial<Record<ConversationStatus['kind'], string>> = { idle: 'Idle', ended: 'Ended', offline: 'Offline', stuck: 'Stalled' };

function StatusWord({ conversation, now }: { conversation: Conversation; now: Date }) {
  const broken = useConnectionBreak(localSession(conversation));
  const connectionBreak = broken && connectionBreakText(broken);
  const status = resolveConversationStatus({
    ...conversation, isAwaitingPermission: false, isCompacting: false, usageLimited: false, connectionBreak,
    offlineLinked: isOfflineLinked(conversation), nowMs: now.getTime(),
  });
  const word = status.label === connectionBreak ? connectionBreak : status.activityWord ?? QUIET[status.kind] ?? status.label;
  const kind = STATUS[status.kind];
  return kind ? <PhoneStatus status={kind}>{word}</PhoneStatus> : <span>{word}</span>;
}

export function PhoneThreads({ label, threads, projects, machine, onOpen }: {
  label: string;
  threads: readonly PhoneThread[];
  projects: readonly MobileProject[];
  /** The machine on screen; a chat of a linked machine names its own. */
  machine: string;
  onOpen: (routeKey: string) => void;
}) {
  useConnectionBreakFeed(); // PAN-7651: the rows show what it publishes
  const now = new Date();
  return (
    <ul aria-label={label} className="divide-y divide-border border-b border-border">
      {threads.map(({ conversation, at }) => {
        const project = conversationProjectRef(conversation, projects);
        const on = conversation.origin === 'linked' ? conversation.machineLabel ?? 'a linked machine' : machine;
        return (
          <li key={conversation.name} data-conversation-name={conversation.name}>
            <PhoneRow
              title={conversation.title?.trim() || conversation.name}
              meta={
                <>
                  <span className="block break-words">{project.key === NO_PROJECT_KEY ? on : `${project.label} · ${on}`}</span>
                  <span className="flex flex-wrap items-center gap-x-2">
                    <StatusWord conversation={conversation} now={now} />
                    {/* The tag moves itself to the end of a row; here it follows the status. */}
                    <span><ConversationProviderTag harness={conversation.harness} model={conversation.model} variant="nested" /></span>
                  </span>
                </>
              }
              age={formatRelativeTime(at, now)}
              onOpen={() => onOpen(conversationRouteKey(conversation))}
            />
          </li>
        );
      })}
    </ul>
  );
}
