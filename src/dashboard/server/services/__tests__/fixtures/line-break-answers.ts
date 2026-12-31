/**
 * PAN-8221: the ten answers that the dashboard and the chat services are compared with, and the text
 * that Overdeck posts for each. Made-up content only. `posted` writes a kept break as two spaces.
 */

export interface LineBreakAnswer {
  readonly name: string;
  readonly answer: string;
  readonly posted: string;
}

/** A kept break. */
const BR = '  \n';
const same = (name: string, answer: string): LineBreakAnswer => ({ name, answer, posted: answer });
const lines = (...all: string[]): string => all.join('\n');
const kept = (...all: string[]): string => all.join(BR);

export const HEADING_AND_TEXT = ['Test result', 'All 214 tests passed on the second run.'] as const;
export const ADDRESS = ['Example GmbH', 'Attn. Jordan Sample', 'Example Street 12', '12345 Sampletown'] as const;

const LIST = lines('- the first point', '- the second point', '', '1. one', '2. two');
const CODE = lines('```ts', 'const first = 1;', 'const second = 2;', '```', '', '    npm run build', '    npm run start');
const TABLE = lines('| Check | Result |', '|---|---|', '| lint | passed |', '| tests | passed |');
const WRAPPED = lines(
  'The change keeps every single line break of an answer in the chat services,',
  'except in a paragraph that somebody wrapped at a fixed width, which still',
  'flows together as it did before.',
);

export const LINE_BREAK_ANSWERS: readonly LineBreakAnswer[] = [
  { name: 'a heading line and its text', answer: lines(...HEADING_AND_TEXT), posted: kept(...HEADING_AND_TEXT) },
  { name: 'a bold line and its text', answer: lines('**Next step**', 'Merge after the review.'), posted: kept('**Next step**', 'Merge after the review.') },
  { name: 'an address', answer: lines(...ADDRESS), posted: kept(...ADDRESS) },
  {
    name: 'two sentences on two lines',
    answer: lines('The build is green.', 'The review is still open.'),
    posted: kept('The build is green.', 'The review is still open.'),
  },
  {
    name: 'a quoted text of two lines',
    answer: lines('> Please check the report', '> before the meeting'),
    posted: kept('> Please check the report', '> before the meeting'),
  },
  {
    name: 'a list item with a second line',
    answer: lines('- Settings page', '  the save button is back', '- Home page'),
    posted: lines(`- Settings page${BR}  the save button is back`, '- Home page'),
  },
  same('a list', LIST),
  same('code', CODE),
  same('a table', TABLE),
  same('a hard-wrapped paragraph', WRAPPED),
];
