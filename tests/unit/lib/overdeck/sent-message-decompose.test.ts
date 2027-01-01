import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { decomposeSentMessage } from '../../../../src/lib/overdeck/sent-message-decompose.js';
import { transformMessageForHarness } from '../../../../src/lib/overdeck/conversation-message.js';

const DIR = '/home/op/.overdeck/conversation-attachments/conv-a';
const paths = [join(DIR, 'one.png'), join(DIR, 'two.pdf'), join(DIR, 'three.txt')];

/** The composer's send text (ComposerFooter: attachment prefix, then the prompt). */
function composed(prompt: string, attachments: readonly string[]): string {
  return [attachments.map((path) => `@${path}`).join('\n'), prompt].filter(Boolean).join('\n');
}

const prompts = ['', 'Fix the bug', 'Line one\nline two\n\n> cited text\n\nAnd a question?'];
const cases = [0, 1, 2, 3].flatMap((count) => prompts.map((prompt) => ({ count, prompt })))
  .filter(({ count, prompt }) => count > 0 || prompt !== '');

describe('decomposeSentMessage (PAN-5852 D-19)', () => {
  it.each(cases)('inverts the composer prefix: $count attachments, prompt %#', ({ count, prompt }) => {
    const attachments = paths.slice(0, count);
    expect(decomposeSentMessage(composed(prompt, attachments), DIR)).toEqual({ prompt, attachmentPaths: attachments });
  });

  it.each(cases)('inverts the inline-paths rewrite: $count attachments, prompt %#', ({ count, prompt }) => {
    const attachments = paths.slice(0, count);
    const delivered = transformMessageForHarness(composed(prompt, attachments), 'opencode', attachments);
    expect(decomposeSentMessage(delivered, DIR)).toEqual({ prompt, attachmentPaths: attachments });
  });

  it('returns the files of a Windows folder with a space, in both forms (PAN-8238)', () => {
    const dir = 'C:\\Users\\Jörg Test\\.overdeck\\conversation-attachments\\conv-a';
    const files = ['one.png', 'two.txt'].map((file) => `C:/Users/Jörg Test/.overdeck/conversation-attachments/conv-a/${file}`);
    const sent = `${files.map((path) => `@"${path}"`).join('\n')}\nhi`;
    for (const text of [sent, transformMessageForHarness(sent, 'opencode', files)]) {
      expect(decomposeSentMessage(text, dir, 'win32')).toEqual({ prompt: 'hi', attachmentPaths: files });
    }
    const outside = '@"C:/Users/Jörg Test/.overdeck/conversation-attachments/conv-a/../conv-b/secret.png"\nhi';
    expect(decomposeSentMessage(outside, dir, 'win32')).toEqual({ prompt: outside, attachmentPaths: [] });
  });

  it('keeps an @path line outside the attachment dir in the prompt', () => {
    const text = '@/some/path/file.ts\nexplain this';
    expect(decomposeSentMessage(text, DIR)).toEqual({ prompt: text, attachmentPaths: [] });
  });

  it('keeps a path that escapes the attachment dir in the prompt', () => {
    const text = `@${DIR}/../conv-b/secret.png\nhi`;
    expect(decomposeSentMessage(text, DIR)).toEqual({ prompt: text, attachmentPaths: [] });
  });

  it('leaves an inline-looking block whose paths are outside the dir untouched', () => {
    const text = 'Use the Read tool to inspect these attached files:\n- /etc/passwd\n\nMessage:\nhi';
    expect(decomposeSentMessage(text, DIR)).toEqual({ prompt: text, attachmentPaths: [] });
  });
});
