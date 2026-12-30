/**
 * What the agents did, in sentences: the issue's prompt as one line, their
 * messages, and their tool calls as quiet one-line actions (PAN-3090). "Latest"
 * on the Overview, "Short" on the Conversation tab and the Simple page read the
 * same messages and the same rows (PAN-8026).
 */
import { useEffect, useRef, useState, type UIEvent } from 'react';
import { Flag, MessageSquareText, Send, Wrench } from 'lucide-react';

import { buildSimpleFeedEntries, type SimpleFeedEntry } from '../../lib/simple/feedEntries';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import type { NeedsYouReason, UserFacingState } from '../../lib/simple/userFacingState';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { cn } from '../../lib/utils';
import { getPendingToolEntry, getPhaseLabel, getWorkingPhase } from '../../lib/workingPhase';
import { ChatMarkdown } from '../chat/ChatMarkdown';
import type { ChatMessage, WorkLogEntry } from '../chat/chat-types';
import { conversationMessagesQueryKey } from '../chat/useConversationMessagesStream';
import { hasRunningTool } from '../chat/useComposerEchoes';
import { useOlderHistory } from '../chat/useOlderHistory';
import { useSessionMessages } from '../chat/useSessionMessages';
import type { Conversation } from '../CommandDeck/ConversationList';

const S = SIMPLE_STRINGS.issue;
export const NO_STORY = 'Nothing has happened yet. What the agents do shows up here.';
const NOTE = 'py-[8px] text-[12px] text-muted-foreground';
const NO_MESSAGES: ChatMessage[] = [];
const NO_WORK: WorkLogEntry[] = [];

export function useWorkStory(conversation: Conversation, agentId: string | undefined, issueTitle: string) {
  const { data, failed } = useSessionMessages(conversation, agentId);
  const messages = data?.messages ?? NO_MESSAGES;
  const workLog = data?.workLog ?? NO_WORK;
  const entries = buildSimpleFeedEntries({ messages, workLog, issueTitle, hasOlder: data?.history?.hasOlder });
  return { entries, messages, workLog, data, failed };
}

/** Props of a scroll box that stays at its newest entry while the reader is there. */
export function useStickToEnd(count: number) {
  const ref = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useEffect(() => {
    const box = ref.current;
    if (box && atEnd.current) box.scrollTop = box.scrollHeight;
  }, [count]);
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const box = event.currentTarget;
    atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  };
  return { ref, onScroll };
}

interface WorkStoryProps {
  conversation: Conversation;
  /** Set for an agent of the issue. */
  agentId?: string;
  issueTitle: string;
  /** Only the newest entries, newest first. Without it the whole story, oldest first, in its own scroll box. */
  limit?: number;
}

export function WorkStory({ conversation, agentId, issueTitle, limit }: WorkStoryProps) {
  const { entries, messages, workLog, data, failed } = useWorkStory(conversation, agentId, issueTitle);
  const older = useOlderHistory({
    queryKey: conversationMessagesQueryKey(conversation.name),
    pagePath: agentId ? `/api/agents/${encodeURIComponent(agentId)}/conversation` : `/api/conversations/${encodeURIComponent(conversation.name)}/messages`,
    history: data?.history,
  });
  const stick = useStickToEnd(entries.length);
  const note = entries.length > 0 ? null
    : data?.error ?? (data && !data.discovering ? NO_STORY : failed ? 'The messages could not be loaded.' : 'Loading the messages…');

  if (limit !== undefined) {
    return note ? <p className={NOTE}>{note}</p> : <div data-testid="work-story">{entries.slice(-limit).reverse().map((entry) => <FeedRow key={entry.id} entry={entry} />)}</div>;
  }
  return (
    <div {...stick} data-testid="work-story" className="h-full overflow-y-auto px-[20px] py-[10px]">
      <div className="mx-auto max-w-[760px]">
        {older.hasOlder ? (
          <button type="button" className="py-[6px] text-[12px] text-primary-ink hover:underline disabled:opacity-60" disabled={older.loadingOlder} onClick={() => void older.loadOlder()}>
            {older.loadingOlder ? 'Loading…' : 'Show what came before'}
          </button>
        ) : null}
        {older.error ? <p role="alert" className={NOTE}>{older.error}</p> : null}
        {note ? <p className={NOTE}>{note}</p> : entries.map((entry) => <FeedRow key={entry.id} entry={entry} />)}
        <LiveRow state="working" running={conversation.sessionAlive && data !== undefined && (data.streaming || hasRunningTool(data))} messages={messages} workLog={workLog} />
      </div>
    </div>
  );
}

/* ── Rows ─────────────────────────────────────────────────────────────── */

export function FeedRow({ entry }: { entry: SimpleFeedEntry }) {
  const [expanded, setExpanded] = useState(false);
  const when = (
    <span className="mt-0.5 flex-none text-[11px] text-muted-foreground">{formatRelativeTime(entry.createdAt, new Date())}</span>
  );

  if (entry.kind === 'system') {
    return (
      <div className="flex gap-2.5 border-b border-border px-0.5 py-2.5">
        <span className="mt-0.5 w-4 flex-none text-muted-foreground"><Flag size={13} /></span>
        <div className="min-w-0 flex-1 text-[12.5px] text-muted-foreground">
          {entry.text}
          <details className="mt-1">
            <summary className="cursor-pointer text-[11.5px] underline underline-offset-2">{S.rawPromptDisclosure}</summary>
            <pre className="mt-2 max-h-[180px] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-accent p-2.5 font-mono text-[11.5px] leading-relaxed">
              {entry.raw}
            </pre>
          </details>
        </div>
        {when}
      </div>
    );
  }

  if (entry.kind === 'say') {
    return (
      <div className="flex gap-2.5 border-b border-border px-0.5 py-2.5">
        <span className="mt-0.5 w-4 flex-none text-muted-foreground"><MessageSquareText size={13} /></span>
        <div className="min-w-0 flex-1 text-[13.5px]">
          {expanded ? <ChatMarkdown text={entry.full} /> : entry.preview}
          {entry.clamp && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="ml-1.5 text-[11.5px] text-info-foreground"
            >
              {expanded ? S.showLess : S.readMore}
            </button>
          )}
        </div>
        {when}
      </div>
    );
  }

  if (entry.kind === 'action') {
    return (
      <div className="flex gap-2.5 border-b border-border px-0.5 py-2.5">
        <span className="mt-0.5 w-4 flex-none text-muted-foreground"><Wrench size={13} /></span>
        <div className={cn('min-w-0 flex-1 truncate text-[13px]', entry.failed ? 'text-destructive-foreground' : 'text-muted-foreground')}>
          {entry.text}
        </div>
        {when}
      </div>
    );
  }

  // reply — a message delivered to the agent. Attribution stays neutral:
  // operator typing and machine feedback are indistinguishable at this layer.
  return (
    <div className="flex gap-2.5 border-b border-border px-0.5 py-2.5">
      <span className="mt-0.5 w-4 flex-none text-muted-foreground"><Send size={13} /></span>
      <div className="min-w-0 flex-1 text-[13px]">
        <span className="mr-1.5 text-[11px] text-muted-foreground">{S.sentToAgent}</span>
        <span className={cn(!expanded && 'line-clamp-3')}>{entry.text}</span>
        {entry.text.length > 280 && (
          <button type="button" onClick={() => setExpanded((v) => !v)} className="ml-1.5 text-[11.5px] text-info-foreground">
            {expanded ? S.showLess : S.readMore}
          </button>
        )}
      </div>
      {when}
    </div>
  );
}

function LiveDot({ className }: { className: string }) {
  return <span aria-hidden className="mt-[7px] flex w-4 flex-none justify-center"><span className={cn('h-1.5 w-1.5 rounded-full', className)} /></span>;
}

export function LiveRow({ state, needsYouReason, running, messages, workLog }: {
  state: UserFacingState;
  needsYouReason?: NeedsYouReason | null;
  running: boolean;
  messages: ChatMessage[];
  workLog: WorkLogEntry[];
}) {
  if (state === 'needs-you') {
    // Stuck or with problems: it asked nothing, and the card says what is wrong.
    if (needsYouReason === 'stuck' || needsYouReason === 'problems') return null;
    return (
      <div className="flex gap-2.5 px-0.5 py-2.5">
        <LiveDot className="bg-warning" />
        <div className="flex-1 text-[13px] text-warning-foreground">
          {needsYouReason === 'start-work' ? S.pausedToStart : S.pausedWaiting}
        </div>
        <span className="mt-0.5 flex-none text-[11px] text-muted-foreground">now</span>
      </div>
    );
  }
  if (running) {
    const phase = getWorkingPhase(messages, workLog);
    const label = getPhaseLabel(phase, getPendingToolEntry(workLog));
    return (
      <div className="flex gap-2.5 px-0.5 py-2.5">
        <LiveDot className="bg-info" />
        <div className="flex-1 text-[13px] text-info-foreground">{label}</div>
        <span className="mt-0.5 flex-none text-[11px] text-muted-foreground">now</span>
      </div>
    );
  }
  if (state === 'ready') {
    return (
      <div className="flex gap-2.5 px-0.5 py-2.5">
        <LiveDot className="bg-success" />
        <div className="flex-1 text-[13px] text-success-foreground">{S.readyLiveRow}</div>
      </div>
    );
  }
  return null;
}
