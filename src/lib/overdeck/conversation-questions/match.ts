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
  asksSomething, contentWords, isBareReply, isNoticeOrCommand, isShortReply, labelOf, messageSentences, noticeText, plainText,
  readQuestion, readsLikeReport, repeatsQuestion, sameQuestion, sentencesOf, sharedWords, startsLikeReply, type AnswerSection, type AnswerText,
  type ReadQuestion,
} from './text.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** So many later messages about something else end the waiting for a reply. */
const IGNORED_AFTER = 5;
/** So many questions back are compared with a new one. */
const REMEMBERED = 200;
const DIALOG_LABEL = 'The agent asked in a dialog';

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
  /** The questions back that the operator marked **Done**: the id of the text that asked first, and when (epoch ms). */
  done?: ReadonlyMap<string, number>;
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
  /** No message of the operator: the agent asked this in a text that answers none (PAN-7734). */
  asks?: true;
}

interface QuestionBack extends ReadQuestion {
  /** The words of the question back and of the message it belongs to. */
  topic: Set<string>;
  place: Place;
  section?: number;
  /** The dialog that asks it. Its result ends the waiting. */
  toolId?: string;
  /** The last text that asked it. */
  lastAt: string;
  /** Later messages about something else. */
  ignored: number;
  closedAt?: string;
}

type Asked = ReadQuestion & Pick<QuestionBack, 'place' | 'section' | 'toolId'>;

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
  if (isNoticeOrCommand(plain)) {
    const words = contentWords(noticeText(plain));
    return sharedWords(words, back.words) >= 2 || sharedWords(words, back.about) >= 3;
  }
  if (isShortReply(plain)) return true;
  const opening = openingWords(plain);
  return sharedWords(opening, back.words) >= 2
    // What the question points at says too little for a message that may be about something else.
    || (startsLikeReply(plain) && (sharedWords(opening, back.topic) >= 1 || sharedWords(opening, back.about) >= 2));
}

/** Whether it says nothing else. A longer message that shares only the topic may be a request of its own. */
const isOnlyReply = (back: QuestionBack, plain: string): boolean => isShortReply(plain) || sharedWords(openingWords(plain), back.words) >= 1;

class Matcher {
  /** Every message that is listed, and every report that asks something, oldest first. */
  readonly questions: Question[] = [];
  /** Listed messages without an answer. */
  private unanswered: Question[] = [];
  /** The newest questions back, those that still wait, and those closed in the last 24 hours. */
  private backs: QuestionBack[] = [];
  private open: QuestionBack[] = [];
  private closed: QuestionBack[] = [];
  /** Questions back with a click on **Done** that is still to come, and those that it closed (PAN-7734). */
  private clicks: Array<{ back: QuestionBack; doneAtMs: number }> = [];
  private done: QuestionBack[] = [];
  /** Parts whose answer promises more, for 24 hours. */
  private promised: Array<{ part: Part; since: string }> = [];

  constructor(private readonly doneIds: ReadonlyMap<string, number>) {}

  /**
   * Applies every click on **Done** before `at` (epoch ms). Until the click a question waits like any other, so a reply
   * from before it keeps the question that it answered.
   */
  passTime(at: number): void {
    if (this.clicks.length === 0) return;
    const due = this.clicks.filter(({ doneAtMs }) => doneAtMs < at);
    this.clicks = this.clicks.filter(({ doneAtMs }) => doneAtMs >= at);
    for (const { back } of due) {
      this.close(back, back.lastAt);
      // Only `done` knows it now: it is not opened again as an answered one, and after a day its words are new.
      this.closed = this.closed.filter((candidate) => candidate !== back);
      this.backs = this.backs.filter((candidate) => candidate !== back);
      this.done.push(back);
    }
  }

  typed(place: Place, text: string): void {
    const plain = plainText(text);
    if (isNoticeOrCommand(plain)) {
      // It names what it answers, so it ends every wait it fits.
      for (const back of this.open.filter((candidate) => repliesTo(candidate, plain))) this.close(back, place.at);
      return;
    }
    const reply = this.open.findLast((back) => repliesTo(back, plain));
    if (reply) this.close(reply, place.at);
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
    const asked = answer.ask && { ...readQuestion(answer.ask.question, answer.ask.about), section: answer.ask.section, place };
    const isDone = asked !== undefined && this.isDone(asked);
    if (asked && !isDone) this.reopen(asked, place.at);
    const isNew = asked !== undefined && !this.joinsOpen(asked) && !isDone;
    this.keepPromises(place, answer);
    if (this.unanswered.length === 0) {
      // A report on other work. What it asks stands at the report.
      if (isNew && !this.backs.some((back) => sameQuestion(back, asked))) this.askAlone(answer.sentence, asked);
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
    if (isNew) this.askBack(last, asked);
    this.unanswered = [];
  }

  /** AskUserQuestion runs inside a turn, so its message may have no answer yet. */
  asked(place: Place, question: string, toolId: string): void {
    const asked = { ...readQuestion(question), place, toolId };
    if (this.joinsOpen(asked) || this.isDone(asked)) return;
    const message = this.unanswered.at(-1);
    if (message) this.askBack(message, asked);
    else this.askAlone(DIALOG_LABEL, asked);
  }

  settled(toolId: string, at: string): void {
    for (const back of this.open.filter((candidate) => candidate.toolId === toolId)) this.close(back, at);
  }

  /** Nothing will answer the messages before an interrupt. */
  stopped(): void {
    this.unanswered = [];
  }

  /** A question in a text that answers no message is an entry of its own, once the operator has asked something. */
  private askAlone(label: string, asked: Asked): void {
    if (this.questions.length === 0) return;
    const entry: Question = { place: asked.place, text: label, label, parts: [], backs: [], asks: true };
    this.questions.push(entry);
    this.askBack(entry, asked);
  }

  private askBack(question: Question, asked: Asked): void {
    const back: QuestionBack = { ...asked, topic: new Set([...asked.words, ...contentWords(question.label)]), lastAt: asked.place.at, ignored: 0 };
    this.backs = [...this.backs.slice(1 - REMEMBERED), back];
    const doneAtMs = this.doneIds.get(back.place.messageId);
    if (doneAtMs !== undefined) this.clicks.push({ back, doneAtMs });
    question.backs.push(back);
    this.open.push(back);
    if (this.open.length > REMEMBERED) this.close(this.open[0]!, back.place.at);
  }

  private close(back: QuestionBack, at: string): void {
    back.closedAt = at;
    this.open = this.open.filter((candidate) => candidate !== back);
    this.closed = [...this.closed.slice(1 - REMEMBERED), back];
  }

  /** Whether this asks what still waits. It keeps waiting where it was asked first, and an answer to either wording fits. */
  private joinsOpen(asked: Asked): boolean {
    const repeated = this.open.filter((back) => repeatsQuestion(back, asked));
    for (const back of repeated) {
      back.ignored = 0;
      back.lastAt = asked.place.at;
      back.about = new Set([...back.about, ...asked.words]);
      if (asked.toolId !== undefined) back.toolId = asked.toolId;
    }
    return repeated.length > 0;
  }

  /**
   * Whether this repeats a question that was marked Done, within 24 hours of the last text that asked it before the
   * click. After that, the same words can be about something else.
   */
  private isDone(asked: Asked): boolean {
    let isDone = false;
    for (const back of this.done) {
      if (msBetween(back.lastAt, asked.place.at) >= DAY_MS || !repeatsQuestion(back, asked)) continue;
      isDone = true;
      back.about = new Set([...back.about, ...asked.words]);
    }
    return isDone;
  }

  /** The agent asks again what was closed today: it is open again. */
  private reopen(asked: ReadQuestion, at: string): void {
    this.closed = this.closed.filter((back) => msBetween(back.closedAt!, at) < DAY_MS);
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
  const { place, label, answer, backs, asks } = question;
  const back = backs.findLast((candidate) => candidate.closedAt === undefined);
  const waits = back && { question: back.question, ...back.place };
  // The list is about what the operator asked: a report is in it only while it waits.
  if (asks) return waits ? [{ id: place.messageId, ...place, label, answer: null, isNew: false, waits, asks }] : [];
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
  const { sendersSince, isNew = () => false, done = new Map() } = options;
  const hasAgents = facts.some((fact) => fact.kind === 'message' && fact.from === 'agent');
  const isOldReport = (fact: { at: string; text: string }): boolean =>
    hasAgents && Boolean(sendersSince) && msBetween(fact.at, sendersSince!) > 0 && readsLikeReport(fact.text);
  const matcher = new Matcher(done);
  for (const fact of facts) {
    const place = placeOf(fact);
    matcher.passTime(Date.parse(fact.at));
    if (fact.kind === 'answer') matcher.answered(place, fact.answer);
    else if (fact.kind === 'ask') matcher.asked(place, fact.question, fact.toolId);
    else if (fact.kind === 'settled') matcher.settled(fact.toolId, fact.at);
    else if (fact.kind === 'stopped') matcher.stopped();
    else if (fact.from === 'typed' && !isOldReport(fact)) matcher.typed(place, fact.text);
  }
  matcher.passTime(Infinity);
  return matcher.questions.flatMap((question) => rowsOf(question, isNew));
}
