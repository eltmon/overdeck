/** A conversation with questions for the tests of this folder (PAN-7670). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { vi } from 'vitest';
import type { ConversationQuestions, QuestionAnswer, QuestionRow, TimelineKey } from '@overdeck/contracts';
import type { ChatMessage, WorkLogEntry } from '../../chat-types';
import { ConversationQuestionsProvider } from '../ConversationQuestions';

export const at = (minute: number): string => new Date(2026, 11, 27, 10, minute).toISOString();
export const answerAt = (minute: number, sentence: string): QuestionAnswer => ({ messageId: `a${minute}`, position: minute, at: at(minute), sentence });
export const question = (minute: number, label: string, extra: Partial<QuestionRow> = {}): QuestionRow =>
  ({ id: `q${minute}`, messageId: `q${minute}`, position: minute, at: at(minute), label, answer: null, isNew: false, ...extra });
export const keyOf = (id: string, minute: number): TimelineKey => [at(minute), minute, 0, id];

const several = answerAt(31, 'The garage is green.');
const partOf = (index: number, heading: string, extra: Partial<QuestionRow>): QuestionRow =>
  question(30, 'Paint the garage, and what does the roof cost?', { id: `q30#${index}`, part: { heading }, answer: several, ...extra });

/** Oldest first, as the server gives them. */
export const ROWS: readonly QuestionRow[] = [
  question(1, 'Why is the disk slow?', {
    answer: answerAt(2, 'The disk is almost full.'),
    waits: { question: 'Shall I clean it up?', messageId: 'a2', position: 2, at: at(2) },
  }),
  question(10, 'Is the network fine?', { answer: answerAt(12, 'Yes, it is fine.'), isNew: true, doubt: 'shared' }),
  partOf(0, 'Garage', { isNew: true }),
  partOf(1, 'Roof', {
    answer: { ...several, sentence: 'I look at the prices.' }, isNew: true, doubt: 'part',
    promise: 'I will tell you the exact number.', later: { ...answerAt(44, 'It costs 900.'), isNew: true },
  }),
  question(50, 'Are you there?'),
];

export const message = (id: string, minute: number, role: 'user' | 'assistant', extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, role, text: id, createdAt: at(minute), completedAt: at(minute), sequence: minute, ...extra });
export const MESSAGES = [message('q1', 1, 'user'), message('a2', 2, 'assistant')];

interface PanelProps {
  messages?: readonly ChatMessage[];
  workLog?: readonly WorkLogEntry[];
  isWorking?: boolean;
  name?: string;
  agentId?: string;
}

/** Renders `children` inside the provider. `answer` can be changed: the next request gets it. */
export async function renderQuestions(children: ReactNode, options: PanelProps & { rows?: readonly QuestionRow[]; tracksSeen?: boolean } = {}) {
  const server: { answer: () => Response; report: () => Response; onOpen: () => void } = {
    answer: () => Response.json({ complete: true, tracksSeen: options.tracksSeen ?? true, rows: options.rows ?? ROWS } satisfies ConversationQuestions),
    report: () => Response.json({ unread: false, markedUnread: false }),
    onOpen: vi.fn(),
  };
  const urls: string[] = [];
  const reports: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (String(input).endsWith('/read-state')) {
      reports.push(JSON.parse(String(init?.body)));
      return server.report();
    }
    if (!String(input).endsWith('/questions')) return new Response('{}', { status: 404 });
    urls.push(String(input));
    return server.answer();
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = ({ messages = MESSAGES, workLog = [], isWorking = false, name = 'conv-a', agentId }: PanelProps) => (
    <QueryClientProvider client={client}>
      <ConversationQuestionsProvider conversationName={name} agentId={agentId} messages={messages} workLog={workLog} isWorking={isWorking} onOpen={server.onOpen}>
        {children}
      </ConversationQuestionsProvider>
    </QueryClientProvider>
  );
  // Until the query has told its answer, which it does with a timer.
  const settle = () => act(async () => {
    for (let round = 0; round < 5; round += 1) {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
      else await new Promise((resolve) => { setTimeout(resolve, 0); });
    }
  });
  const view = render(ui(options));
  await settle();
  return {
    ...view, server, settle, reports,
    /** The requests since the last call. */
    asked: () => urls.splice(0),
    update: async (props: PanelProps) => { view.rerender(ui(props)); await settle(); },
  };
}
