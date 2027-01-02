/**
 * PAN-8432 — a screen reader hears the last message of a finished turn, once, and only when it is new.
 *
 * What the conversation shows one second after its data is there counts as known, and so does every message
 * of a turn that was spoken. The second is needed twice:
 *  - the first payload counts as received before its rows are in the cache, so rows read at once are old text;
 *  - Codex, Pi and others mark the text between two tool calls as completed, so only text that stays the last
 *    thing for a second is the answer.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { plainText } from '../../../../../lib/overdeck/conversation-questions/text.js';
import { announce } from '../../lib/announcer';
import { stripFlywheelTickLines } from '../../lib/flywheelTickLine';
import type { ChatMessage } from './chat-types';

const SETTLE_MS = 1_000;
/** A screen reader cannot skip inside a live message, and the whole answer is one heading away. */
const SPOKEN_CHARS = 300;
const CODE_BLOCK = /^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm;

/** The answer as one line of plain text, without status lines and code. Empty when nothing else is left. */
export function spokenAnswer(text: string): string {
  const plain = plainText(stripFlywheelTickLines(text).replace(CODE_BLOCK, '\nCode block.\n'));
  if (plain.length <= SPOKEN_CHARS) return plain;
  // One character more, so that a word that ends exactly at the limit stays.
  const end = plain.lastIndexOf(' ', SPOKEN_CHARS);
  return `${plain.slice(0, end > 0 ? end : SPOKEN_CHARS)}… More in the conversation.`;
}

const isFinished = (message: ChatMessage): boolean => Boolean(message.completedAt) && !message.streaming;

interface AnswerAnnouncement {
  name: string;
  title: string;
  serverMessages: ChatMessage[];
  /** The agent works. It must come from the server messages only, not from messages that wait to be sent. */
  busy: boolean;
  /** The transcript is there and no longer loading. */
  ready: boolean;
  rootRef: RefObject<HTMLElement | null>;
}

export function useAnswerAnnouncement({ name, title, serverMessages, busy, ready, rootRef }: AnswerAnnouncement): void {
  const known = useRef<{ name: string; ids: Set<string> } | null>(null);
  const latest = useRef({ title, serverMessages });
  useEffect(() => {
    latest.current = { title, serverMessages };
  });

  useEffect(() => {
    if (!ready || known.current?.name === name) return;
    const timer = setTimeout(() => {
      // A message that is still being written is new when it is finished.
      known.current = { name, ids: new Set(latest.current.serverMessages.filter(isFinished).map(({ id }) => id)) };
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [name, ready]);

  const last = serverMessages.at(-1);
  const answer = ready && !busy && last?.role === 'assistant' && isFinished(last) && last.text ? last : null;
  const answerId = answer?.id;
  const answerText = answer?.text;
  // After the effect above: on a just opened conversation both wait for the same second, and its rows must be known first.
  useEffect(() => {
    if (answerId === undefined || answerText === undefined) return;
    const timer = setTimeout(() => {
      const seen = known.current;
      if (seen?.name !== name || seen.ids.has(answerId)) return;
      for (const { id } of latest.current.serverMessages) seen.ids.add(id);
      const spoken = spokenAnswer(answerText);
      if (!spoken) return;
      const panel = rootRef.current?.closest('[data-conversation-panel]') ?? rootRef.current;
      const from = panel?.contains(document.activeElement) ? '' : ` from ${latest.current.title}`;
      announce(`Answer${from}: ${spoken}`, `answer:${name}:${answerId}`);
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [name, answerId, answerText, rootRef]);
}
