/**
 * "My questions" of a whole conversation (PAN-7670): which text answers which
 * message, what the agent asked back, and what still waits. Pure: the caller
 * reads the facts and knows the senders.
 *
 * The answer to a message is the first finished text after it. Later texts
 * report on other work, so the last text of a turn would be wrong here.
 */
import type { QuestionAnswer, QuestionRow } from '@overdeck/contracts';

import {
  asksSomething, contentWords, isBareReply, isNoticeOrCommand, isShortReply, labelOf, messageSentences, plainText, readQuestion,
  readsLikeReport, sameQuestion, sentencesOf, sharedWords, startsLikeReply, type AnswerSection, type AnswerText,
  type ReadQuestion,
} from './text.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** So many later messages about something else end the waiting for a reply. */
const IGNORED_AFTER = 5;
/** So many questions back are compared with a new one. */
const REMEMBERED = 200;

interface Place {
  messageId: string;
  position: number;
  at: string;
}

/** One entry of the conversation, in transcript order. */
export type ConversationFact = Place & (
  /** `text` is the message without its wrappers (`userMessageText`). */
  | { kind: 'message'; from: 'typed' | 'agent' | 'other'; text: string }
  | { kind: 'answer'; answer: AnswerText }
  /** AskUserQuestion, and the result of that call. */
  | { kind: 'ask'; question: string; toolId: string }
  | { kind: 'settled'; toolId: string }
  /** The operator interrupted the turn. */
  | { kind: 'stopped' }
);

export interface MatchOptions {
  /** The time of the first recorded sender. An older report of an agent has no sender and looks typed. */
  sendersSince?: string | null;
  /** Whether nobody saw this answer yet. */
  isNew?: (answer: Place) => boolean;
}

/** A part of a message, or the whole one: what one row shows of its answer. */
interface Part {
  heading?: string;
  sentence: string;
  promise?: string;
  /** What a later answer must be about: any of `topic`, and one word of `title`. */
  title: Set<string>;
  topic: Set<string>;
  doubt?: 'part' | 'shared';
  later?: QuestionAnswer;
}

interface Question {
  place: Place;
  text: string;
  label: string;
  answer?: Place;
  parts: Part[];
  /** What was asked back about it, oldest first. The newest one that is open waits. */
  backs: QuestionBack[];
}

interface QuestionBack extends ReadQuestion {
  /** The words of the question back and of the message it belongs to. */
  topic: Set<string>;
  place: Place;
  section?: number;
  toolId?: string;
  /** Later messages about something else. */
  ignored: number;
  closedAt?: string;
}

const msBetween = (from: string, to: string): number => Date.parse(to) - Date.parse(from);
const placeOf = ({ messageId, position, at }: Place): Place => ({ messageId, position, at });

/** The parts of a message by the headings of its answer, or null when the answer does not split it. */
function splitByHeadings(text: string, sections: readonly AnswerSection[]): Part[] | null {
  const sentences = messageSentences(text).filter((sentence) => sentence.split(' ').length >= 3)
    .map((sentence) => contentWords(sentence));
  if (sentences.length < 2) return null;
  const free = new Set(sentences.keys());
  let matched = 0;
  const parts = sections.map(({ heading, sentence, promise, words }): Part => {
    const title = contentWords(heading);
    const section = new Set(words);
    let best: { index: number; score: number } | null = null;
    for (const index of free) {
      const inHeading = sharedWords(title, sentences[index]!);
      const score = 3 * inHeading + sharedWords(section, sentences[index]!);
      if (inHeading > 0 && (best === null || score > best.score)) best = { index, score };
    }
    if (best) {
      free.delete(best.index);
      matched += 1;
    }
    return {
      heading, sentence, title,
      topic: new Set([...title, ...section, ...(best ? sentences[best.index]! : [])]),
      ...(promise ? { promise } : {}),
      ...(best ? {} : { doubt: 'part' as const }),
    };
  });
  return matched >= 2 ? parts : null;
}

const openingWords = (plain: string): Set<string> => contentWords(sentencesOf(plain)[0] ?? plain);

/** Whether a typed message replies to this question back. */
function repliesTo(back: QuestionBack, plain: string): boolean {
  if (isNoticeOrCommand(plain)) return sharedWords(contentWords(plain), back.words) >= 2;
  if (isShortReply(plain)) return true;
  const opening = openingWords(plain);
  return (startsLikeReply(plain) && sharedWords(opening, back.topic) >= 1) || sharedWords(opening, back.words) >= 2;
}

/** Whether it says nothing else. A longer message that shares only the topic may be a request of its own. */
const isOnlyReply = (back: QuestionBack, plain: string): boolean => isShortReply(plain) || sharedWords(openingWords(plain), back.words) >= 1;

class Matcher {
  /** Every message that is listed, oldest first. */
  readonly questions: Question[] = [];
  /** Listed messages without an answer. */
  private unanswered: Question[] = [];
  /** The newest questions back, those that still wait, and those closed in the last 24 hours. */
  private backs: QuestionBack[] = [];
  private open: QuestionBack[] = [];
  private closed: QuestionBack[] = [];
  /** Parts whose answer promises more, for 24 hours. */
  private promised: Array<{ part: Part; since: string }> = [];

  typed(place: Place, text: string): void {
    const plain = plainText(text);
    const reply = this.open.findLast((back) => repliesTo(back, plain));
    if (reply) this.close(reply, place.at);
    if (isNoticeOrCommand(plain)) return;
    for (const back of [...this.open]) {
      back.ignored += 1;
      if (back.ignored >= IGNORED_AFTER) this.close(back, place.at);
    }
    if ((reply ? isOnlyReply(reply, plain) : isBareReply(plain)) && !asksSomething(plain)) return;
    const question: Question = { place, text, label: labelOf(text), parts: [], backs: [] };
    this.questions.push(question);
    this.unanswered.push(question);
  }

  answered(place: Place, answer: AnswerText): void {
    const asked = answer.ask && { ...readQuestion(answer.ask.question), section: answer.ask.section, place };
    if (asked) this.repeated(asked, place.at);
    this.keepPromises(place, answer);
    if (this.unanswered.length === 0) {
      // A report on other work. What it asks belongs to the last question.
      const last = this.questions.findLast((question) => question.answer !== undefined);
      if (asked && last && !this.backs.some((back) => sameQuestion(back, asked))) this.askBack(last, asked);
      return;
    }
    const words = new Set([...answer.words, ...(answer.sections ?? []).flatMap((section) => section.words)]);
    for (const question of this.unanswered) {
      question.answer = place;
      const topic = contentWords(question.text);
      const together = this.unanswered.length > 1 && sharedWords(topic, words) === 0;
      question.parts = (answer.sections && splitByHeadings(question.text, answer.sections)) ?? [{
        sentence: answer.sentence,
        title: contentWords(question.label),
        topic: new Set([...topic, ...words]),
        ...(answer.promise ? { promise: answer.promise } : {}),
        ...(together ? { doubt: 'shared' as const } : {}),
      }];
      for (const part of question.parts) if (part.promise) this.promised.push({ part, since: place.at });
    }
    const last = this.unanswered.at(-1)!;
    if (asked && !this.open.some((back) => sameQuestion(back, asked))) this.askBack(last, asked);
    this.unanswered = [];
  }

  /** AskUserQuestion runs inside a turn, so its message may have no answer yet. */
  asked(place: Place, question: string, toolId: string): void {
    const about = this.unanswered.at(-1) ?? this.questions.at(-1);
    const asked = { ...readQuestion(question), place, toolId };
    if (about && !this.open.some((back) => sameQuestion(back, asked))) this.askBack(about, asked);
  }

  settled(toolId: string, at: string): void {
    const back = this.open.find((candidate) => candidate.toolId === toolId);
    if (back) this.close(back, at);
  }

  /** Nothing will answer the messages before an interrupt. */
  stopped(): void {
    this.unanswered = [];
  }

  private askBack(question: Question, asked: ReadQuestion & Pick<QuestionBack, 'place' | 'section' | 'toolId'>): void {
    const back: QuestionBack = { ...asked, topic: new Set([...asked.words, ...contentWords(question.label)]), ignored: 0 };
    question.backs.push(back);
    this.backs = [...this.backs.slice(1 - REMEMBERED), back];
    this.open.push(back);
    if (this.open.length > REMEMBERED) this.close(this.open[0]!, back.place.at);
  }

  private close(back: QuestionBack, at: string): void {
    back.closedAt = at;
    this.open = this.open.filter((candidate) => candidate !== back);
    this.closed = [...this.closed.slice(1 - REMEMBERED), back];
  }

  /** The agent asks again: what waits keeps waiting, and what was closed today is open again. */
  private repeated(asked: ReadQuestion, at: string): void {
    this.closed = this.closed.filter((back) => msBetween(back.closedAt!, at) < DAY_MS);
    for (const back of this.open) if (sameQuestion(back, asked)) back.ignored = 0;
    for (const back of this.closed.filter((candidate) => sameQuestion(candidate, asked))) {
      this.closed = this.closed.filter((candidate) => candidate !== back);
      back.closedAt = undefined;
      back.ignored = 0;
      this.open.push(back);
    }
  }

  private keepPromises(place: Place, answer: AnswerText): void {
    const head = new Set(answer.head);
    this.promised = this.promised.filter(({ part, since }) => {
      if (msBetween(since, place.at) >= DAY_MS) return false;
      if (sharedWords(head, part.title) < 1 || sharedWords(head, part.topic) < 3) return true;
      part.later = { ...place, sentence: answer.sentence };
      return false;
    });
  }
}

function rowsOf(question: Question, isNew: (answer: Place) => boolean): QuestionRow[] {
  const { place, label, answer, backs } = question;
  const back = backs.findLast((candidate) => candidate.closedAt === undefined);
  const waits = back && { question: back.question, ...back.place };
  if (!answer) return [{ id: place.messageId, ...place, label, answer: null, isNew: false, ...(waits ? { waits } : {}) }];
  // A section names a part only in the text that split the message.
  const waitingPart = back?.place.messageId === answer.messageId ? back.section ?? question.parts.length - 1 : question.parts.length - 1;
  return question.parts.map((part, index) => ({
    id: part.heading === undefined ? place.messageId : `${place.messageId}#${index}`,
    ...place,
    label,
    ...(part.heading === undefined ? {} : { part: { heading: part.heading } }),
    answer: { ...answer, sentence: part.sentence },
    isNew: isNew(answer),
    ...(part.promise ? { promise: part.promise } : {}),
    ...(part.later ? { later: { ...part.later, isNew: isNew(part.later) } } : {}),
    ...(waits && index === Math.min(waitingPart, question.parts.length - 1) ? { waits } : {}),
    ...(part.doubt ? { doubt: part.doubt } : {}),
  }));
}

/** The rows of "My questions", oldest first. */
export function matchQuestions(facts: readonly ConversationFact[], options: MatchOptions = {}): QuestionRow[] {
  const { sendersSince, isNew = () => false } = options;
  const hasAgents = facts.some((fact) => fact.kind === 'message' && fact.from === 'agent');
  const isOldReport = (fact: { at: string; text: string }): boolean =>
    hasAgents && Boolean(sendersSince) && msBetween(fact.at, sendersSince!) > 0 && readsLikeReport(fact.text);
  const matcher = new Matcher();
  for (const fact of facts) {
    const place = placeOf(fact);
    if (fact.kind === 'answer') matcher.answered(place, fact.answer);
    else if (fact.kind === 'ask') matcher.asked(place, fact.question, fact.toolId);
    else if (fact.kind === 'settled') matcher.settled(fact.toolId, fact.at);
    else if (fact.kind === 'stopped') matcher.stopped();
    else if (fact.from === 'typed' && !isOldReport(fact)) matcher.typed(place, fact.text);
  }
  return matcher.questions.flatMap((question) => rowsOf(question, isNew));
}
