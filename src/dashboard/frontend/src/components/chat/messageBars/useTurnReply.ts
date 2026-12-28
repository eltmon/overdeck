/** The last answer of a mark's turn, for the preview of its bar (PAN-7204). */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { compareTimelineKeys, encodeTimelineCursor, timelineKeyOfMessage, userMessagePreview, type TimelineKey } from '@overdeck/contracts';
import { fetchWithTimeout } from '../../../lib/apiFetch';
import type { ChatMessage } from '../chat-types';
import type { Mark } from './marks';

/** A pointer that only passes over the bars asks for nothing. */
const READ_DELAY_MS = 200;
const PAGE_ROWS = 10;

/** The last answer from the mark up to the end of its turn. */
function lastAnswer(messages: readonly ChatMessage[], { key, messageId, turnEnd }: Mark): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const at = timelineKeyOfMessage(message);
    if (compareTimelineKeys(at, key) < 0) return null;
    if (message.role === 'assistant' && message.text.trim() && (!turnEnd || compareTimelineKeys(at, turnEnd) < 0)) {
      return message.id === messageId ? null : userMessagePreview(message.text);
    }
  }
  return null;
}

async function readAnswer(pagePath: string, mark: Mark, before: TimelineKey, signal: AbortSignal): Promise<string | null> {
  const response = await fetchWithTimeout(`${pagePath}?before=${encodeURIComponent(encodeTimelineCursor(before))}&limit=${PAGE_ROWS}`, { signal });
  if (!response.ok) throw new Error(`Failed to load the answer (${response.status})`);
  const page = await response.json() as { messages: ChatMessage[] };
  return lastAnswer(page.messages, mark);
}

export function useTurnReply(mark: Mark, messages: readonly ChatMessage[], pagePath: string | null | undefined): string | null {
  const [restedOn, setRestedOn] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setRestedOn(mark.messageId), READ_DELAY_MS);
    return () => clearTimeout(timer);
  }, [mark.messageId]);

  const oldest = messages.find((message) => message.sequence !== undefined);
  const isLoaded = oldest !== undefined && compareTimelineKeys(timelineKeyOfMessage(oldest), mark.key) <= 0;
  const hasAnswer = mark.kind !== 'compaction' && mark.kind !== 'question';
  const { turnEnd } = mark;
  const { data } = useQuery({
    queryKey: ['turn-reply', pagePath, mark.messageId, turnEnd?.[3]],
    queryFn: ({ signal }) => readAnswer(pagePath!, mark, turnEnd!, signal),
    enabled: hasAnswer && !isLoaded && restedOn === mark.messageId && !!pagePath && turnEnd !== null,
    staleTime: Infinity,
    retry: false,
  });
  if (!hasAnswer) return null;
  return isLoaded ? lastAnswer(messages, mark) : data ?? null;
}
