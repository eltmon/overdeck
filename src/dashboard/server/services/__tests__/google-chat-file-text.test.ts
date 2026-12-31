/** PAN-8250: a text file as one message in Google Chat. What stands in the code block is the file, byte for byte. */
import { describe, expect, it } from 'vitest';

import { closes, opensFence } from '../answer-line-breaks.js';
import { FILE_TEXT_MAX_BYTES, googleChatFileText } from '../google-chat-file-text.js';

/** Blank context lines, tabs, spaces at the end of a line, `**`, two lines that Markdown would join, and fences. */
const PATCH = [
  '--- a/docs/run.md', '+++ b/docs/run.md', '@@ -1,9 +1,10 @@', ' # Run', ' ', '\tindented\twith tabs  ', '-old line   ', '+new `line` with **stars** and _bars_ \t',
  ' ', '', ' ```bash', ' npm test', ' ```', '+````md', '+````', ' 2 < 3 && "ä" → 😀 \\', '',
].join('\n');

const textOf = (name: string, content: string | Buffer): string => {
  const result = googleChatFileText(name, Buffer.from(content as string));
  if ('why' in result) throw new Error(result.why);
  return result.text;
};
const whyNot = (name: string, content: string | Buffer): string | null => {
  const result = googleChatFileText(name, Buffer.from(content as string));
  return 'why' in result ? result.why : null;
};
/** The title, and what a reader of Markdown takes out of the one code block. */
function read(text: string): { title: string; content: string; after: string[] } {
  const [title = '', opening = '', ...lines] = text.split('\n');
  const fence = opensFence(opening)!;
  const end = lines.findIndex((line) => closes(line, fence));
  return { title, content: lines.slice(0, end).map((line) => `${line}\n`).join(''), after: lines.slice(end + 1) };
}

describe('googleChatFileText', () => {
  it('has the name and then the whole patch in one code block, byte for byte', () => {
    const { title, content, after } = read(textOf('login_fix.patch', PATCH));
    expect(title).toBe('`login_fix.patch`');
    expect(Buffer.from(content).equals(Buffer.from(PATCH))).toBe(true);
    expect(after).toEqual([]);
  });

  it.each([['none', 'a\n', 3], ['single ones', 'a `b` c\n', 3], ['three', '```\na\n```\n', 4], ['five in a line', 'x ````` y\n', 6]])('has a fence longer than every run of backticks: %s', (_what, content, length) => {
    const text = textOf('notes.md', content);
    expect(text).toBe(`\`notes.md\`\n${'`'.repeat(length)}\n${content}${'`'.repeat(length)}`);
    expect(read(text).content).toBe(content);
  });

  it('keeps empty lines at the start and the end, and says when the last line has no end', () => {
    expect(read(textOf('a.txt', '\n\n  a\n\n\n'))).toEqual({ title: '`a.txt`', content: '\n\n  a\n\n\n', after: [] });
    expect(read(textOf('a.json', '{}'))).toEqual({ title: '`a.json` (no line break at the end of the file)', content: '{}\n', after: [] });
  });

  it('takes a patch of 5,444 bytes, and never cuts one: the limit counts the message as JSON', () => {
    expect(read(textOf('s23.patch', `${'+const a = 1;\n'.repeat(388)}${'x'.repeat(11)}\n`)).content).toHaveLength(5_444);
    const around = Buffer.byteLength(JSON.stringify(textOf('a.txt', '\n')));
    const fits = `${'x'.repeat(FILE_TEXT_MAX_BYTES - around)}\n`;
    expect(Buffer.byteLength(JSON.stringify(textOf('a.txt', fits)))).toBe(FILE_TEXT_MAX_BYTES);
    expect(whyNot('a.txt', `x${fits}`)).toBe('too_long');
    // Each of them is two bytes in JSON, and an umlaut is two bytes everywhere.
    for (const two of ['"', '\t', '\n', 'ä']) expect(whyNot('a.txt', two.repeat(FILE_TEXT_MAX_BYTES / 2)), two).toBe('too_long');
  });

  it.each<[string, string, string | Buffer, string]>([
    ['a picture', 'shot.png', 'text', 'service_kind'],
    ['a PDF', 'plan.PDF', '%PDF-1.7', 'service_kind'],
    ['bytes that are no UTF-8', 'a.txt', Buffer.from([0x61, 0xff, 0x0a]), 'service_kind'],
    ['a zero byte', 'a.txt', 'a\0b', 'service_kind'],
    ['Windows line breaks', 'a.patch', 'a\r\nb\r\n', 'not_exact'],
    ['a terminal color', 'a.log', '\u001b[31mred', 'not_exact'],
    ['a byte order mark', 'a.csv', '\ufeffa,b\n', 'not_exact'],
    ['a mention of everybody', 'a.md', 'hi <users/all>\n', 'not_exact'],
    ['a mention by address', 'a.md', '<chat-user data-user="users/1">\n', 'not_exact'],
  ])('refuses %s, which would not arrive as it is', (_what, name, content, why) => {
    expect(whyNot(name, content)).toBe(why);
  });

  it('lets no name format the message or call a person', () => {
    expect(textOf('a`b` <users/all>.md', 'x\n').split('\n')[0]).toBe('`a b users/all .md`');
  });
});
