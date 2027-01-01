/**
 * Whether a sentence asks Overdeck itself for help (PAN-8315).
 *
 * True only when the whole sentence is such a call. In doubt it is a wish: the AI still answers a wish
 * that was a call, but a wish that Overdeck answers with its four steps is lost. So "help me make a
 * game" and "I need help with my garden page" go to the AI.
 */
const MOST_WORDS = 12;

const OPENING = '(?:hi|hello|please|(?:can|could|will) you|i need|i want)';
const CALLS = [
  'help(?: me| please)?',
  'some help',
  'help me (?:to )?set (?:(?:this|it|me|you|overdeck) )?up',
  'help me (?:to )?install(?: this| it| overdeck)?',
  'set me up',
  'how do i start',
  'how does this work',
  'what do i do(?: now)?',
  'what should i do',
  'i do not know what to do',
  'i am stuck',
];
const CALL = new RegExp(`^(?:${OPENING} )*(?:${CALLS.join('|')})(?: please)?$`);

export function isCallForHelp(text: string): boolean {
  const sentence = text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\bdont\b/g, 'do not')
    .replace(/\bim\b/g, 'i am');
  return sentence.split(' ').length <= MOST_WORDS && CALL.test(sentence);
}
