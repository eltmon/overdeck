/** PAN-8028: the guard that keeps the words for the state of an issue in one table. */
import { describe, expect, it } from 'vitest';

import { countStateWords } from '../../../scripts/lint-state-words.mjs';

describe('countStateWords', () => {
  it.each([
    ['a word of the table', "const label = 'Planned, not started';"],
    ['a word of the table in JSX', '<span>\n  In review\n</span>'],
    ['a retired word', '<p>Writing code</p>'],
    ['a new word behind a comparison', "const label = state === 'in-review' ? 'Cooking' : null;"],
    ['a new word in JSX behind a comparison', "{derived?.state === 'planned' && open && <b>Soon</b>}"],
    ['a new word in a map', "const LABELS = { 'changes-requested': { text: 'Go again' } };"],
    ['a one-word value in a map', "const LABELS = { parked: 'Parked' };"],
    ['a new word of a case', "switch (state) { case 'working': return 'Cooking'; default: return null; }"],
    ['a new word after an if', "if (state === 'backlog') return `Later, ${n} left`;"],
  ])('counts %s', (_name, source) => {
    expect(countStateWords(source)).toBe(1);
  });

  it.each([
    ['a value of the table', "const label = state === 'in-review' ? ISSUE_WORDS.inReview : words.text;"],
    ['a class name or a tone', "const TONE = { working: 'info', parked: 'text-muted-foreground' };"],
    ['the text of another state name', "const label = state === 'open' ? 'Cooking' : null;"],
    ['the other side of the comparison', "const label = state === 'planned' ? null : 'Cooking';"],
    ['the section "Needs you"', '<h2>Needs you</h2>'],
    ['a one-word value that a pull request uses too', '<span>Merged</span>'],
    ['a comment', "// 'Writing code' was the word until PAN-8028\nconst a = 1;"],
  ])('leaves out %s', (_name, source) => {
    expect(countStateWords(source)).toBe(0);
  });

  it('counts each text once, also inside two comparisons', () => {
    expect(countStateWords("const a = state === 'planned' ? (kind === 'working' ? 'Soon' : 'Later') : null;")).toBe(2);
  });
});
