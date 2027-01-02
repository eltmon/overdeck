/**
 * The rules of "My questions" for one text (PAN-7670). Pure functions: no model
 * call, no database. `match.ts` applies them to a whole conversation.
 */

/** Words that say nothing about the topic. */
const STOP_WORDS = new Set((
  'about after again also because before could does done from have into just know like make more need only over really '
  + 'shall should some still sure than that their them then there these they thing things think this those what when where which '
  + 'while will with would your you want doing going'
).split(' '));

const LABEL_CHARS = 120;
const LABEL_QUESTION_CHARS = 160;
const SENTENCE_CHARS = 240;
const SHORT_SENTENCE_CHARS = 25;
const SECTION_WORDS = 80;
const ANSWER_WORDS = 200;
const HEAD_CHARS = 300;
/** A question back stands at the end of a text. */
const ASKING_BLOCKS = 3;
/** "Should I start them?" only points at something: with fewer words of its own, a question needs the text above it (PAN-7734). */
const OWN_WORDS = 3;
const ABOUT_WORDS = 80;

/** One heading of an answer and what stands below it. */
export interface AnswerSection {
  heading: string;
  sentence: string;
  /** Content words of the section. */
  words: string[];
  promise?: string;
}

/** What the matcher needs of a finished text. It is stored, so the text is read once. */
export interface AnswerText {
  sentence: string;
  words: string[];
  /** Content words of the first 300 characters: what the text opens with. */
  head: string[];
  promise?: string;
  /**
   * The question the agent asks back, and the index of the section it stands in. `about` has the content words of the
   * last blocks up to the question, only when it has too few of its own.
   */
  ask?: { question: string; section?: number; about?: string[] };
  /** Only with two or more headings: fewer never split a message. */
  sections?: AnswerSection[];
}

function cut(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const short = text.slice(0, chars);
  // Never end in the middle of a surrogate pair.
  return `${(/[\uD800-\uDBFF]$/.test(short) ? short.slice(0, -1) : short).trimEnd()}…`;
}

/** The text without status lines, code, tables and pictures. */
function proseOf(text: string): string {
  return text
    .split('\n').filter((line) => !/^\s*flywheel-tick:/.test(line)).join('\n')
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .split('\n').filter((line) => !/^\s*\|/.test(line)).join('\n')
    .replace(/!\[[^\][]*\]\([^)\n]{0,2000}\)/g, '')
    .trim();
}

/** One line without markdown marks. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/!?\[([^\][]*)\]\([^)\n]{0,2000}\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/(?<![\w*])\*([^\s*][^*\n]*)\*(?![\w*])/g, '$1')
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Prose in paragraphs and list items. */
function blocksOf(prose: string): string[] {
  return prose.split(/\n\s*\n|\n(?=\s*(?:[-*+]|\d+[.)])\s)/).map((block) => block.trim()).filter(Boolean);
}

/** The heading a whole line is (`## Costs`, `**1. Costs**`), without its number. */
export function headingOf(line: string): string | null {
  const match = /^\s*(?:#{1,6}\s+(\S.*)|\*\*([^*]+)\*\*:?)\s*$/.exec(line);
  return match ? plainText(match[1] ?? match[2]!).replace(/^\d+[.)]\s*/, '') || null : null;
}

/** The sentences of one plain line. `0.101.0`, `e.g.` and `No. 5` do not end one. */
export function sentencesOf(plain: string): string[] {
  const sentences: string[] = [];
  const add = (part: string): void => {
    const sentence = part.trim();
    if (!sentence) return;
    const previous = sentences.at(-1);
    const continues = previous !== undefined && (
      /\b(?:e\.g|i\.e|vs|approx|Dr|Mr|Mrs|Ms)\.$/.test(previous)
      || (/\bNo\.$/.test(previous) && /^\d/.test(sentence))
      || (previous.endsWith('.') && /^\p{Ll}/u.test(sentence))
    );
    if (continues) sentences[sentences.length - 1] = `${previous} ${sentence}`;
    else sentences.push(sentence);
  };
  let start = 0;
  for (const end of plain.matchAll(/(?<![.!?])[.!?]+["”’)\]]*(?=\s|$)/g)) {
    add(plain.slice(start, end.index + end[0].length));
    start = end.index + end[0].length;
  }
  add(plain.slice(start));
  return sentences;
}

const proseSentences = (prose: string): string[] => blocksOf(prose).flatMap((block) => sentencesOf(plainText(block)));

/** The sentences of a message, for the match with the headings of its answer. */
export const messageSentences = (text: string): string[] => proseSentences(proseOf(text));

/** The words that carry the topic, in a form that makes `delete`, `deleting` and `deletion` equal. */
export function contentWords(text: string): Set<string> {
  const words = new Set<string>();
  for (const [word] of plainText(text).toLowerCase().matchAll(/[\p{L}\p{N}]{4,}/gu)) {
    if (!STOP_WORDS.has(word)) words.add(word.replace(/(?:ions?|ing|ed|es|s|e)$/, ''));
  }
  return words;
}

export function sharedWords(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size > b.size) return sharedWords(b, a);
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared;
}

/** A message in one line. */
export function labelOf(text: string): string {
  const plain = plainText(text);
  if (plain.length <= LABEL_CHARS) return plain || 'Attached files';
  return messageSentences(text).find((sentence) => sentence.endsWith('?') && sentence.length <= LABEL_QUESTION_CHARS)
    ?? cut(plain, LABEL_CHARS);
}

function firstSentence(prose: string): string {
  const sentences = blocksOf(prose).filter((block) => headingOf(block) === null)
    // A block can open with its heading, without an empty line between them.
    .flatMap((block) => sentencesOf(plainText(block.split('\n').filter((line) => headingOf(line) === null).join('\n'))));
  let first = sentences[0] ?? '';
  for (let next = 1; first.length < SHORT_SENTENCE_CHARS && next < sentences.length; next += 1) first += ` ${sentences[next]}`;
  return cut(first, SENTENCE_CHARS);
}

const PROMISES = [
  /\b(?:i|we)(?:['’]ll| will)\b[^.?!]{0,60}\b(?:tell you|let you know|report|get back|answer|show you|send you)/i,
  /\byou(?:['’]ll| will)\s+(?:then\s+)?(?:get|hear|have)\b/i,
  /\b(?:full|final|exact) (?:answer|result|number)s?\b[^.?!]{0,40}\b(?:follow|come)/i,
];

const promiseOf = (prose: string): string | undefined => {
  const promise = proseSentences(prose).find((sentence) => PROMISES.some((pattern) => pattern.test(sentence)));
  return promise === undefined ? undefined : cut(promise, SENTENCE_CHARS);
};

/** What a question asks, without its lead-in: "My question was: do you …?" */
export const questionCore = (question: string): string => question.replace(/^.*:\s+/, '');

/** "Why did it stop? Because …" is no question to the operator. */
function isRhetorical(question: string): boolean {
  return /^(?:(?:so|but|and),? )*(?:why|how|what)\b/i.test(questionCore(question))
    && !/\b(?:you|your|should|shall|may)\b/i.test(questionCore(question));
}

/** The last question of the last three blocks, and what it is about when it only points at something. */
function questionBack(prose: string): { question: string; about?: string[] } | undefined {
  const blocks = blocksOf(prose).filter((block) => headingOf(block) === null).map((block) => sentencesOf(plainText(block)));
  for (let index = blocks.length - 1; index >= Math.max(0, blocks.length - ASKING_BLOCKS); index -= 1) {
    const at = blocks[index]!.findLastIndex((sentence) => /\?["”’)\]]*$/.test(sentence) && !isRhetorical(sentence));
    if (at === -1) continue;
    const question = blocks[index]![at]!;
    if (contentWords(question).size >= OWN_WORDS) return { question };
    const above = [...blocks.slice(Math.max(0, index + 1 - ASKING_BLOCKS), index).flat(), ...blocks[index]!.slice(0, at + 1)];
    return { question, about: [...contentWords(above.join(' '))].slice(-ABOUT_WORDS) };
  }
  return undefined;
}

function sectionsOf(prose: string): Array<AnswerSection & { prose: string }> {
  const sections: Array<{ heading: string; lines: string[] }> = [];
  for (const line of prose.split('\n')) {
    const heading = headingOf(line);
    if (heading !== null) sections.push({ heading, lines: [] });
    else sections.at(-1)?.lines.push(line);
  }
  return sections.map(({ heading, lines }) => {
    const section = lines.join('\n').trim();
    const promise = promiseOf(section);
    return {
      heading,
      sentence: firstSentence(section),
      words: [...contentWords(section)].slice(0, SECTION_WORDS),
      ...(promise ? { promise } : {}),
      prose: section,
    };
  });
}

/** What a finished text says. Null when nothing but a status line is left. */
export function readAnswer(text: string): AnswerText | null {
  const withoutStatus = text.split('\n').filter((line) => !/^\s*flywheel-tick:/.test(line)).join('\n').trim();
  if (!withoutStatus) return null;
  const prose = proseOf(text);
  const promise = promiseOf(prose);
  const back = questionBack(prose);
  const sections = sectionsOf(prose);
  const askedIn = back === undefined || sections.length < 2
    ? -1
    : sections.findLastIndex((section) => proseSentences(section.prose).includes(back.question));
  return {
    sentence: firstSentence(prose) || cut(plainText(withoutStatus), SENTENCE_CHARS),
    words: [...contentWords(prose)].slice(0, ANSWER_WORDS),
    head: [...contentWords(plainText(prose).slice(0, HEAD_CHARS))],
    ...(promise ? { promise } : {}),
    ...(back ? { ask: { ...back, question: cut(back.question, SENTENCE_CHARS), ...(askedIn === -1 ? {} : { section: askedIn }) } } : {}),
    ...(sections.length < 2 ? {} : { sections: sections.map(({ prose: _prose, ...section }) => section) }),
  };
}

const REPLY = /^(?:(?:yes|yeah|yep|no|nope|ok|okay|sure|go|do it|please do|agreed|correct|right|thanks|thank you|perfect|great|both|neither|publish|let['’]?s|\d[a-d]|[b-d])\b|a(?=$|[^\w\s]|\s+(?:and|or|for|is|please|with)\b)|\d+(?:[.),:](?=\s|$)|(?=$|\s+(?:\d|(?:and|or|for|is|please|with)\b))))/i;
const REPLY_WORDS = 8;
const BARE_REPLY_WORDS = 2;

/** It starts like a reply to a question: "yes", "1A", "let's". */
export const startsLikeReply = (plain: string): boolean => REPLY.test(plain);

/** Nothing but a reply. "Yeah I think we would prefer to …" is a message of its own. */
export const isShortReply = (plain: string): boolean => startsLikeReply(plain) && plain.split(' ').length <= REPLY_WORDS;

/** "ok thanks": it says nothing, also when nothing was asked. "Correct the typo" does. */
export const isBareReply = (plain: string): boolean => startsLikeReply(plain) && plain.split(' ').length <= BARE_REPLY_WORDS;

/** It asks something: a question mark, or a question word that opens a clause. */
export function asksSomething(plain: string): boolean {
  return /\?|(?:^|[,.;:!]\s*|\b(?:and|also|but|so)\s+)(?:why|what|whats|how|when|where|who|which|can you|could you|is there|are you|did you|do you|does)\b/i.test(plain);
}

const ANSWER_NOTICE = /^Operator answered (?:your question(?: \([^)]*\))?|the pending questions?):?\s*/;

/** What a notice says, without the words that every answer by button starts with. */
export const noticeText = (plain: string): string => plain.replace(ANSWER_NOTICE, '');

/** Overdeck's own texts that count as typed, and slash commands. A path such as `/home/me` is no command. */
export const isNoticeOrCommand = (plain: string): boolean =>
  /^(?:Operator answered (?:your question|the pending question)|Resumed from dashboard|<command-(?:name|message)>|\/[\w:.-]+(?=\s|$))/.test(plain);

/** It names an issue or a pull request and asks nothing: what an agent reports, not what a person asks. */
export const readsLikeReport = (text: string): boolean => /\d{4}|#\d/.test(text) && !text.includes('?');

/** A question back, read once: it is compared with many others. */
export interface ReadQuestion {
  question: string;
  words: Set<string>;
  /** What it points at, from the text above it. Empty when its own words say enough. */
  about: Set<string>;
  /** The bare text after the lead-in. */
  core: string;
  /** The numbers of what it names: `7111` of `PAN-7111` or `#7111`. A count such as "3 repairs" names nothing. */
  ids: ReadonlySet<string>;
}

export const readQuestion = (question: string, about: readonly string[] = []): ReadQuestion => ({
  question,
  words: contentWords(question),
  about: new Set(about),
  core: questionCore(question).toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim(),
  ids: new Set([...plainText(question).matchAll(/(?:#|\p{L}-?)(\d+)|(\d{3,})/gu)].map((match) => match[1] ?? match[2]!)),
});

/** "Delete PAN-7111?" and "Delete PAN-7222?" are two questions, however many other words they share. */
const nameOthers = ({ ids: a }: ReadQuestion, { ids: b }: ReadQuestion): boolean =>
  a.size > 0 && b.size > 0 && ![...a].some((id) => b.has(id));

/** Two questions back are one: the same text after the lead-in, or most of the same words. */
export function sameQuestion(a: ReadQuestion, b: ReadQuestion): boolean {
  if (a.core !== '' && a.core === b.core) return true;
  if (nameOthers(a, b)) return false;
  const shared = sharedWords(a.words, b.words);
  return shared >= 3 && shared >= 0.6 * Math.min(a.words.size, b.words.size);
}

/**
 * Looser than `sameQuestion`: an open question in other words (PAN-7734). Only for questions that still wait. With
 * closed ones, a new question that resembles one of last week would never be listed.
 */
export function repeatsQuestion(a: ReadQuestion, b: ReadQuestion): boolean {
  if (sameQuestion(a, b)) return true;
  if (nameOthers(a, b)) return false;
  const shared = sharedWords(a.words, b.words);
  return (shared >= 2 && shared >= 0.6 * Math.min(a.words.size, b.words.size))
    || sharedWords(a.about, b.words) >= 3 || sharedWords(b.about, a.words) >= 3;
}
