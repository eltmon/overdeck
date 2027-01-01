/**
 * "My questions" of one conversation (PAN-7670): the rows of the server, whether the list is open and on which
 * filter, and the jump to an answer. Mounted once per ConversationPanel, beside the bookmarks.
 *
 * The timeline reads only the jump, from a context of its own, so the list draws no message again.
 */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import { countQuestions, isNewQuestion, type ConversationQuestions, type QuestionRow, type TimelineKey } from '@overdeck/contracts';
import { fetchWithTimeout } from '../../../lib/apiFetch';
import type { ChatMessage, WorkLogEntry } from '../chat-types';
import type { TimelineJumpRequest, TimelineJumpState } from '../messagesTimeline/useTimelineJump';

export type QuestionsFilter = 'all' | 'new' | 'waits';
/** `message`: a message of several parts. Its answer is the start of the text that has them. */
export type QuestionTarget = 'answer' | 'message' | 'later' | 'waits';

export interface QuestionsJump {
  request: TimelineJumpRequest & { key: TimelineKey };
  row: QuestionRow;
  target: QuestionTarget;
  /** Null when it goes to the message itself, because nothing answers it yet. */
  answerTo: string | null;
  /** The part to show, by its heading. */
  heading?: string;
  /** Null until the timeline answered. */
  state: TimelineJumpState | null;
}

export interface ConversationQuestionsValue {
  conversationName: string;
  /** Oldest first. */
  rows: readonly QuestionRow[];
  tracksSeen: boolean;
  /** The rows are the server's newest: none is being read. */
  isReady: boolean;
  /** These answers were on screen and the server knows it. */
  markSeen: (answerIds: readonly string[]) => void;
  /** Ends the waiting of the question that this text asked (PAN-7734). Null in an agent session, which stores nothing. */
  markDone: ((messageId: string) => void) | null;
  /** The text whose **Done** could not be saved. */
  doneFailed: string | null;
  counts: { fresh: number; waiting: number };
  isOpen: boolean;
  filter: QuestionsFilter;
  /** The rows that were new when **New** was chosen. They stay in it, also when they were seen meanwhile. */
  keptNew: ReadonlySet<string>;
  open: (filter?: QuestionsFilter, keptNew?: ReadonlySet<string>) => void;
  /** Escape gives the focus back to the button. */
  close: (options?: { returnFocus: boolean }) => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
  jump: QuestionsJump | null;
  jumpTo: (row: QuestionRow, target: QuestionTarget) => void;
  /** Takes the "Answer to" line away. */
  endJump: () => void;
}

interface QuestionsJumpValue {
  request: TimelineJumpRequest | null;
  settle: (nonce: number, state: TimelineJumpState) => void;
}

const ConversationQuestionsContext = createContext<ConversationQuestionsValue | null>(null);
const QuestionsJumpContext = createContext<QuestionsJumpValue | null>(null);

export const useConversationQuestions = (): ConversationQuestionsValue | null => useContext(ConversationQuestionsContext);
/** "2 new, 1 waits for you", or nothing. */
export function questionCountsText({ fresh, waiting }: ConversationQuestionsValue['counts']): string {
  return [
    ...(fresh > 0 ? [`${fresh} new`] : []),
    ...(waiting > 0 ? [`${waiting} ${waiting === 1 ? 'waits' : 'wait'} for you`] : []),
  ].join(', ');
}
export const useQuestionsJump = (): QuestionsJumpValue | null => useContext(QuestionsJumpContext);

/** Steps of one read. The server reads at most 64 MiB of a transcript in each. */
const MAX_STEPS = 1000;
const NO_ROWS: readonly QuestionRow[] = [];
const NONE: ReadonlySet<string> = new Set();

const isQuestions = (value: unknown): value is ConversationQuestions =>
  typeof value === 'object' && value !== null && Array.isArray((value as { rows?: unknown }).rows);

/** Null: this server, or the machine that has the conversation, does not know questions. */
async function readQuestions(path: string, signal: AbortSignal): Promise<ConversationQuestions | null> {
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const response = await fetchWithTimeout(path, { signal });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Failed to load the questions (${response.status})`);
    const answer: unknown = await response.json();
    if (!isQuestions(answer)) return null;
    if (answer.complete) return answer;
  }
  throw new Error('The transcript could not be read to its end');
}

interface Newest {
  user: string | null;
  finished: string | null;
  /** The newest AskUserQuestion after `user`, and whether it was answered. It can come without a text. */
  ask: string | null;
}

/** The newest message of the user side and the newest finished text, without rows that only the browser has. */
function newestOf(messages: readonly ChatMessage[], workLog: readonly WorkLogEntry[]): Newest {
  let user: string | null = null;
  let finished: string | null = null;
  let userSequence = -1;
  for (let i = messages.length - 1; i >= 0 && (user === null || finished === null); i -= 1) {
    const message = messages[i]!;
    if (message.sequence === undefined) continue;
    if (message.role === 'user') {
      if (user === null) userSequence = message.sequence;
      user ??= message.id;
    } else if (message.role === 'assistant' && message.completedAt && !message.streaming) finished ??= message.id;
  }
  for (let i = workLog.length - 1; i >= 0; i -= 1) {
    const { id, toolTitle, sequence, result, resultBytes } = workLog[i]!;
    if (sequence !== undefined && sequence < userSequence) break;
    if (toolTitle === 'AskUserQuestion') return { user, finished, ask: `${id} ${result === undefined && resultBytes === undefined ? 'waits' : 'answered'}` };
  }
  return { user, finished, ask: null };
}

/** A read that started before a report still has the older marks, so what was seen here stays seen. */
function withSeen(rows: readonly QuestionRow[], seen: ReadonlySet<string>): readonly QuestionRow[] {
  if (seen.size === 0) return rows;
  return rows.map((row) => {
    const isAnswerSeen = row.isNew && row.answer !== null && seen.has(row.answer.messageId);
    const isLaterSeen = row.later?.isNew === true && seen.has(row.later.messageId);
    if (!isAnswerSeen && !isLaterSeen) return row;
    return { ...row, ...(isAnswerSeen ? { isNew: false } : {}), ...(isLaterSeen && row.later ? { later: { ...row.later, isNew: false } } : {}) };
  });
}

/** What was marked Done here waits no more, also before the server says so. A report is listed only while it waits. */
function withDone(rows: readonly QuestionRow[], done: ReadonlySet<string>): readonly QuestionRow[] {
  if (done.size === 0) return rows;
  return rows.flatMap((row) => {
    if (!row.waits || !done.has(row.waits.messageId)) return [row];
    if (row.asks) return [];
    const { waits: _waits, ...answered } = row;
    return [answered];
  });
}

async function sendDone(name: string, messageId: string): Promise<boolean> {
  try {
    const response = await fetchWithTimeout(`/api/conversations/${encodeURIComponent(name)}/read-state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'seen', done: [messageId] }),
      keepalive: true,
    });
    return response.ok;
  } catch {
    return false;
  }
}

function placeOf(row: QuestionRow, target: QuestionTarget): { messageId: string; position: number; at: string } {
  if (target === 'later' && row.later) return row.later;
  if (target === 'waits' && row.waits) return row.waits;
  return row.answer ?? row;
}

export function ConversationQuestionsProvider({ conversationName, agentId, messages, workLog, isWorking, onOpen, children }: {
  conversationName: string;
  /** Set for the panel of an agent session. */
  agentId?: string | undefined;
  messages: readonly ChatMessage[];
  workLog: readonly WorkLogEntry[];
  isWorking: boolean;
  /** The list lies over the messages: the panel shows them. */
  onOpen: () => void;
  children: ReactNode;
}) {
  const owner = agentId ?? conversationName;
  const { user, finished, ask } = newestOf(messages, workLog);
  const { data, isFetching, refetch } = useQuery({
    queryKey: ['conversation-questions', agentId ? 'agent' : 'conversation', owner],
    queryFn: ({ signal }) => readQuestions(
      agentId ? `/api/agents/${encodeURIComponent(agentId)}/conversation/questions` : `/api/conversations/${encodeURIComponent(conversationName)}/questions`,
      signal,
    ),
    enabled: user !== null || finished !== null,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: true,
  });

  // A new message, a question in a dialog or its answer, or a finished turn. While the agent works, its texts before tool calls answer nothing.
  const askedRef = useRef<(Newest & { owner: string }) | null>(null);
  useEffect(() => {
    if (user === null && finished === null) return;
    const asked = askedRef.current;
    if (asked?.owner === owner && asked.user === user && asked.ask === ask && (isWorking || asked.finished === finished)) return;
    askedRef.current = { owner, user, finished, ask };
    // The first read of a conversation is the query's own.
    if (asked?.owner === owner) void refetch();
  }, [owner, user, finished, ask, isWorking, refetch]);

  const [seen, setSeen] = useState<{ owner: string; ids: ReadonlySet<string> }>({ owner, ids: NONE });
  const [done, setDone] = useState<{ owner: string; ids: ReadonlySet<string>; failed: string | null }>({ owner, ids: NONE, failed: null });
  const rows = withDone(withSeen(data?.rows ?? NO_ROWS, seen.ids), done.ids);
  const counts = countQuestions(rows);
  const [view, setView] = useState<{ owner: string; isOpen: boolean; filter: QuestionsFilter; keptNew: ReadonlySet<string> }>(
    { owner, isOpen: false, filter: 'all', keptNew: NONE });
  const [jump, setJump] = useState<QuestionsJump | null>(null);
  // The panel stays mounted when another conversation is chosen.
  if (view.owner !== owner) {
    setView({ owner, isOpen: false, filter: 'all', keptNew: NONE });
    setJump(null);
    setSeen({ owner, ids: NONE });
    setDone({ owner, ids: NONE, failed: null });
  }
  const buttonRef = useRef<HTMLButtonElement>(null);
  const nonceRef = useRef(0);

  const close = (options?: { returnFocus: boolean }) => {
    setView((previous) => ({ ...previous, isOpen: false }));
    if (options?.returnFocus) buttonRef.current?.focus({ preventScroll: true });
  };
  const settle = (nonce: number, state: TimelineJumpState) => {
    if (nonce !== nonceRef.current) return;
    setJump((previous) => (previous?.request.nonce === nonce ? { ...previous, state } : previous));
    if (state === 'found') close({ returnFocus: true });
  };

  const markDone = async (messageId: string) => {
    setDone((previous) => ({ ...previous, ids: new Set([...previous.ids, messageId]), failed: null }));
    const isSaved = await sendDone(conversationName, messageId);
    // An older question of the same message can wait again.
    if (isSaved) void refetch();
    else setDone((previous) => (previous.owner === owner
      ? { owner, ids: new Set([...previous.ids].filter((id) => id !== messageId)), failed: messageId } : previous));
  };

  const value: ConversationQuestionsValue = {
    conversationName,
    rows,
    tracksSeen: data?.tracksSeen ?? false,
    isReady: data !== undefined && !isFetching,
    // A report can end after another conversation was chosen. A fork has the same message ids.
    markSeen: (answerIds) => setSeen((previous) => (previous.owner === owner ? { owner, ids: new Set([...previous.ids, ...answerIds]) } : previous)),
    markDone: agentId ? null : (messageId) => void markDone(messageId),
    doneFailed: done.failed,
    counts,
    isOpen: view.isOpen,
    filter: view.filter,
    keptNew: view.keptNew,
    open: (filter, keptNew) => {
      if (!view.isOpen) {
        onOpen();
        // The note about an answer that is gone belongs to the list that showed it.
        setJump((previous) => (previous?.state === 'missing' ? null : previous));
      }
      setView({ owner, isOpen: true, filter: filter ?? view.filter, keptNew: keptNew ?? new Set(rows.filter(isNewQuestion).map((row) => row.id)) });
    },
    close,
    buttonRef,
    jump,
    jumpTo: (row, target) => {
      nonceRef.current += 1;
      const { messageId, position, at } = placeOf(row, target);
      setJump({
        request: { nonce: nonceRef.current, messageId, key: [at, position, 0, messageId], ...(target === 'waits' ? { isPlace: true } : {}) },
        row,
        target,
        answerTo: messageId === row.messageId ? null : target === 'message' ? row.label : row.part?.heading ?? row.label,
        ...(target === 'answer' && row.part ? { heading: row.part.heading } : {}),
        state: null,
      });
    },
    endJump: () => setJump(null),
  };
  return (
    <ConversationQuestionsContext.Provider value={value}>
      <QuestionsJumpContext.Provider value={{ request: jump?.request ?? null, settle }}>{children}</QuestionsJumpContext.Provider>
    </ConversationQuestionsContext.Provider>
  );
}
