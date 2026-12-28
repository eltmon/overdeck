/**
 * PAN-7734: a conversation of several days with the size and the last evening of the one in the issue. About 600
 * messages and 1200 finished texts; every text is invented.
 */
import type { ConversationFact } from '../match.js';
import { readAnswer } from '../text.js';

const PLACES = ['harbor', 'library', 'museum', 'station', 'bakery', 'garden', 'theater', 'airport', 'stadium', 'market', 'hospital', 'school'];
const THINGS = ['calendar', 'invoice', 'ticket', 'camera', 'printer', 'heating', 'elevator', 'parking', 'lighting', 'catalog', 'archive'];
const STATES = ['is repaired and runs again', 'waits for a spare part', 'was checked twice without a finding', 'gets a new cable tomorrow', 'has a clean log since Monday'];

/** Each stops waiting after five later messages about something else. */
const ASKED = [
  'Shall I order another boiler for the harbor?', 'May the painters come on Thursday morning?', 'Do you prefer oak or steel for the shelves?',
  'Should the museum open one hour later in winter?', 'Can I throw away the broken chairs?', 'May I tell the neighbors about the noise?',
  'Shall the trams stop at the theater again?', 'Do you want printed menus or a blackboard?', 'Should I rent a second truck for Sunday?',
  'May I lend the projector to the library?', 'Shall I replace the locks of the cellar?', 'Do you want the roses pruned before spring?',
];

const START = Date.UTC(2026, 11, 14);
const EVENING = Date.UTC(2026, 11, 28);
const ROUNDS = 590;

/** Times of the last evening, for `until`. */
export const FIRST_REPORT = '2026-12-28T00:15:00.000Z';
export const SECOND_REPORT = '2026-12-28T00:25:00.000Z';
/** Before the operator says anything about the two mistakes. */
export const BEFORE_REPLIES = '2026-12-28T00:36:00.000Z';
export const BUTTON = '2026-12-28T00:42:00.000Z';

export const SHORT_QUESTION = 'Should I start them?';
export const NOTICE = 'Operator answered your question (q-00000042):\n\nQ: Start the two fixes for deleting accounts and lost phones?\nA: Start both now\n(Two agents begin tonight.)';

type Line = [at: number, from: 'typed' | 'agent' | 'answer', text: string];

function daysBefore(): Line[] {
  const lines: Line[] = [];
  const step = (EVENING - START) / (ROUNDS + 40);
  for (let round = 0; round < ROUNDS; round += 1) {
    const at = START + round * step;
    const place = PLACES[round % PLACES.length]!;
    const thing = THINGS[round % THINGS.length]!;
    const report = `The ${thing} of the ${place} ${STATES[round % STATES.length]!}.`;
    // One message in six is typed, the others are agents that report.
    if (round % 6 === 0) lines.push([at, 'typed', `How far is the ${thing} of the ${place}?`]);
    else lines.push([at, 'agent', `Report ${1000 + round}: ${report}`]);
    lines.push([at + 60_000, 'answer', `${report}\n\nNothing else changed since the last report.`]);
    // Some reports ask something, which later messages end.
    lines.push([at + 120_000, 'answer', round % 48 === 7 && ASKED[(round - 7) / 48]
      ? `The ${place} is done for today.\n\n${ASKED[(round - 7) / 48]!}`
      : `**The ${place} is done for today.** The next one is the ${PLACES[(round + 1) % PLACES.length]!}.`]);
  }
  return lines;
}

const evening = (time: string): number => Date.parse(`2026-12-${time < '12' ? '28' : '27'}T${time}:00.000Z`);

const LAST_EVENING: Line[] = [
  [evening('23:22'), 'typed', 'Do we need the paid account for the weather maps?'],
  [evening('23:24'), 'answer', 'No, the free account is enough for the weather maps.\n\nIt allows a thousand calls a day, and we use about forty.'],
  [evening('23:40'), 'answer', 'The harbor is done for today, and the log is clean.'],
  [evening('23:52'), 'answer', '**The museum runs again.** The spare part came this afternoon.'],
  [evening('00:04'), 'answer', 'The archive moved to the new shelf without a loss.'],
  [evening('00:10'), 'answer', 'All reports of the evening are read.'],
  [evening('00:15'), 'answer', `The test of the app found two mistakes that people would notice.\n\n1. **Deleting an account** leaves its pictures on the server.\n2. **A lost phone** stays signed in after the password changed.\n\n${SHORT_QUESTION}`],
  [evening('00:20'), 'agent', 'Report 2001: the bakery has a clean log.'],
  [evening('00:25'), 'answer', 'The bakery is done for today.\n\nOne thing is still open from before.\n\nShould I start the two fixes for deleting accounts and lost phones?'],
  [evening('00:28'), 'agent', 'Report 2002: the elevator of the station runs again.'],
  [evening('00:30'), 'agent', 'Report 2003: the parking of the airport is open.'],
  [evening('00:36'), 'answer', 'Both reports are read, and nothing is wrong.'],
  [evening('00:38'), 'typed', 'My browser has forty tabs open and gets slow in the evening'],
  [evening('00:39'), 'answer', 'Forty tabs need about six gigabytes, so the browser gets slow.'],
  [evening('00:40'), 'typed', 'Operator answered your question (q-00000041):\n\nQ: Close the browser tabs that nobody used today?\nA: Close them'],
  [evening('00:42'), 'typed', NOTICE],
];

export const LONG_CONVERSATION: readonly ConversationFact[] = [...daysBefore(), ...LAST_EVENING].map(([ms, from, text], index) => {
  const at = new Date(ms).toISOString();
  const place = { messageId: `${from}-${at.slice(5, 16)}-${index}`, position: index * 100, at };
  return from === 'answer' ? { ...place, kind: 'answer', answer: readAnswer(text)! } : { ...place, kind: 'message', from, text };
});
