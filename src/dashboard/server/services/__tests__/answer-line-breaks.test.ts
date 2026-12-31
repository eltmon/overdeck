/** PAN-8221: which single line breaks of an answer are kept, and which paragraphs count as hard-wrapped. */
import { describe, expect, it } from 'vitest';

import { keepLineBreaks } from '../answer-line-breaks.js';
import { LINE_BREAK_ANSWERS } from './fixtures/line-break-answers.js';

/** A line of `length` characters that ends in a letter, or in `end`. */
const line = (length: number, end = ''): string => `${'word '.repeat(30).slice(0, length - end.length - 1)}x${end}`;
const joined = (...lines: string[]): void => expect(keepLineBreaks(lines.join('\n'))).toBe(lines.join('\n'));
const broken = (...lines: string[]): void => expect(keepLineBreaks(lines.join('\n'))).toBe(lines.join('  \n'));

describe('the ten answers', () => {
  it.each(LINE_BREAK_ANSWERS)('posts $name', ({ answer, posted }) => {
    expect(keepLineBreaks(answer)).toBe(posted);
  });

  it('gives the same text when it is applied twice', () => {
    for (const { posted } of LINE_BREAK_ANSWERS) expect(keepLineBreaks(posted)).toBe(posted);
  });
});

describe('a hard-wrapped paragraph', () => {
  const last = line(70);

  it('is joined when every condition is just met', () => {
    joined(line(60), `${'y'.repeat(10)} ${line(59)}`);
    joined(line(120), `abc ${line(20)}`);
  });

  it('keeps its breaks when a line is longer than 120 characters', () => {
    broken(line(121), `abc ${line(20)}`);
  });

  it('keeps its breaks when a line but the last is shorter than 60 characters', () => {
    broken(line(59), `${'y'.repeat(12)} ${line(57)}`);
  });

  it('keeps its breaks when the next word would have fit', () => {
    // 64 + 1 + 5 = 70, which is the longest line: the word had room.
    broken(line(64), `words ${line(64)}`);
    joined(line(65), `words ${line(64)}`);
  });

  it('keeps its breaks when every line but the last ends a sentence', () => {
    for (const end of ['.', '!', '?', ':', ';', '.)', '."', '.**', ':`', '._', '.]']) broken(line(70, end), last);
    // One line that runs on is enough.
    joined(line(70, '.'), line(70), last);
  });

  it('judges the whole run, not each pair of lines', () => {
    broken(line(70), line(70), 'short', last);
  });

  it('measures a quoted line without its marks', () => {
    joined(`> ${line(65)}`, `> words ${line(64)}`);
    broken(`> ${line(58)}`, `> ${line(70)}`);
  });
});

describe('what is no prose', () => {
  it('leaves the line above a heading, a rule, a title line, a fence and a table as it is', () => {
    joined('text', '# Heading', 'text');
    joined('text', '***', 'text');
    joined('Title', '===', 'text');
    joined('Title', '-', 'text');
    joined('text', '~~~', 'code', 'more code', '~~~', 'text');
    joined('text', 'a | b', '--|--', '1 | 2', 'a row without a pipe', '', 'text');
  });

  it('breaks again after a table and after a code block', () => {
    expect(keepLineBreaks('| a |\n|---|\n| 1 |\n\nb\nc')).toBe('| a |\n|---|\n| 1 |\n\nb  \nc');
    expect(keepLineBreaks('```\na\nb\n```\nc\nd')).toBe('```\na\nb\n```\nc  \nd');
  });

  it('leaves a code block whose longer fence holds a shorter one, and one that is never closed', () => {
    joined('````', '```', 'a', 'b', '````');
    joined('```', 'a', 'b');
    broken('``` `inline` ```', 'b');
  });

  it('leaves quoted code, and ends it with its quote', () => {
    joined('> ```', '> a', '> b', '> ```');
    expect(keepLineBreaks('> ```\n> a\nb\nc')).toBe('> ```\n> a\nb  \nc');
  });

  it('leaves indented code after an empty line, and only there', () => {
    joined('', '    a', '    b', '', 'text');
    broken('text', '    more of the same paragraph');
  });
});

describe('lists and quotes', () => {
  it('starts a run at each list item', () => {
    joined('- a', '* b', '+ c', '1) d');
    expect(keepLineBreaks('Steps\n1. a\n2. b')).toBe('Steps\n1. a\n2. b');
  });

  it('takes another number than 1 as a line of a paragraph, because it starts no list there', () => {
    broken('The release is planned for', '2027. It is not final.');
  });

  it('keeps the break of a line that goes on with a quote without its mark', () => {
    broken('> quoted', 'and still quoted');
    joined('text', '> a quote of its own');
    expect(keepLineBreaks('> a\n>\n> b\n> c')).toBe('> a\n>\n> b  \n> c');
  });
});

describe('the text itself', () => {
  it('turns Windows line ends into plain ones', () => {
    expect(keepLineBreaks('a\r\nb\r\n\r\nc')).toBe('a  \nb\n\nc');
  });

  it('leaves a line that already ends with two spaces or a backslash, and completes one space', () => {
    expect(keepLineBreaks('a  \nb\\\nc \nd')).toBe('a  \nb\\\nc  \nd');
  });

  it('stays within maxChars and leaves the breaks further down plain', () => {
    const text = 'a\nb\nc\nd';
    expect(keepLineBreaks(text, text.length)).toBe(text);
    expect(keepLineBreaks(text, text.length + 1)).toBe(text);
    expect(keepLineBreaks(text, text.length + 5)).toBe('a  \nb  \nc\nd');
    expect(keepLineBreaks(text, text.length + 6)).toBe('a  \nb  \nc  \nd');
    // Twice gives the same, and a text that is too long already is not cut.
    expect(keepLineBreaks('a  \nb  \nc\nd', text.length + 5)).toBe('a  \nb  \nc\nd');
    expect(keepLineBreaks(text, 2)).toBe(text);
  });
});
