/**
 * PAN-7718 WI-3: an answer cleaned for Google Chat and cut into parts it accepts.
 */
import { describe, expect, it } from 'vitest';

import { CUT_NOTE } from '../delegation-conversations.js';
import { PART_MAX_BYTES, PARTS_MAX, safeGoogleChatText, splitMessage } from '../google-chat-text.js';

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const fences = (text: string): number => text.split('\n').filter((line) => line.startsWith('```')).length;

describe('safeGoogleChatText', () => {
  it('hides a secret', () => {
    // Built at run time: push protection reads a literal token as a leak.
    const token = ['xoxb', 'a1b2c3d4e5f6g7h8i9j0k1l2'].join('-');
    expect(safeGoogleChatText(`uses ${token} here`)).not.toContain(token);
  });

  it('breaks user, all-users and app mentions, and keeps links', () => {
    expect(safeGoogleChatText('<users/all> <users/123> <chat-user data-user="users/1">Ada</chat-user>')).toBe(
      '<\u200busers/all> <\u200busers/123> <\u200bchat-user data-user="users/1">Ada<\u200b/chat-user>',
    );
    const links = 'see [the log](https://a.test/users/1) and <https://b.test/x>, if a < b';
    expect(safeGoogleChatText(links)).toBe(links);
  });
});

describe('splitMessage', () => {
  it('leaves a text that fits as it is, also when a code block in it never ends', () => {
    expect(splitMessage('CI is red.\n\n```ts\nx')).toEqual(['CI is red.\n\n```ts\nx']);
    expect(splitMessage('x'.repeat(PART_MAX_BYTES))).toHaveLength(1);
    expect(splitMessage('  \n')).toEqual([]);
  });

  it('every part is within 4,000 bytes, also with emoji', () => {
    for (const text of ['👩‍🚀 '.repeat(1_500), '🚀'.repeat(3_000), 'é'.repeat(5_000), '漢'.repeat(6_000), `a${'🚀'.repeat(3_000)}`]) {
      const parts = splitMessage(text);
      expect(parts.length).toBeGreaterThan(1);
      for (const part of parts) {
        expect(bytes(part)).toBeLessThanOrEqual(PART_MAX_BYTES);
        expect(part.isWellFormed()).toBe(true);
      }
      expect(parts.join('').replaceAll(' ', '')).toBe(text.replaceAll(' ', ''));
    }
  });

  it('cuts at an empty line, else at a line end, else at a space', () => {
    const [a, b] = ['a'.repeat(2_500), 'b'.repeat(2_500)];
    expect(splitMessage(`${a} a\na\n\n${b}`)).toEqual([`${a} a\na`, b]);
    expect(splitMessage(`${a} a\n${b}`)).toEqual([`${a} a`, b]);
    expect(splitMessage(`${a} ${b}`)).toEqual([a, b]);
    // An empty line near the start would leave most of the part unused.
    expect(splitMessage(`Title\n\n${a} ${b}`)).toEqual([`Title\n\n${a}`, b]);
  });

  it('reopens a code fence with its language', () => {
    const line = 'const answer = 42; // forty-two';
    const code = Array.from({ length: 300 }, () => line).join('\n');
    const text = `Look:\n\n\`\`\`ts\n${code}\n\`\`\`\n\nThat is all.`;
    const parts = splitMessage(text);
    expect(parts.length).toBeGreaterThan(2);
    for (const [index, part] of parts.entries()) {
      expect(bytes(part)).toBeLessThanOrEqual(PART_MAX_BYTES);
      expect(fences(part) % 2).toBe(0);
      if (index > 0) expect(part.startsWith('```ts\n')).toBe(true);
      if (index < parts.length - 1) expect(part.endsWith('\n```')).toBe(true);
    }
    expect(parts.join('\n').split('\n').filter((entry) => entry === line)).toHaveLength(300);
  });

  it('does not open a block again when the cut is just before its end', () => {
    const code = 'x'.repeat(3_980);
    const parts = splitMessage(`\`\`\`\n${code}\n\`\`\`\n\n${'after '.repeat(20)}`);
    expect(parts).toEqual([`\`\`\`\n${code}\n\`\`\``, 'after '.repeat(20).trim()]);
  });

  it('closes a longer fence with its own marker, and takes no inline code for one', () => {
    const inner = `\`\`\`\`md\n\`\`\`ts\n${'word '.repeat(900)}`;
    const [first, second] = splitMessage(inner);
    expect(first!.endsWith('\n````')).toBe(true);
    expect(second!.startsWith('````md\n')).toBe(true);
    expect(splitMessage(`\`\`\`inline\`\`\` ${'word '.repeat(900)}`).join('')).not.toContain('\n```');
  });

  it('ends the fifth part with the dashboard line', () => {
    const parts = splitMessage('word '.repeat(5_000));
    expect(parts).toHaveLength(PARTS_MAX);
    expect(parts[4]!.endsWith(CUT_NOTE)).toBe(true);
    expect(CUT_NOTE.trim()).toBe('The full answer is in the Overdeck dashboard on this machine.');
    for (const part of parts) expect(bytes(part)).toBeLessThanOrEqual(PART_MAX_BYTES);
    for (const part of parts.slice(0, 4)) expect(part).not.toContain('dashboard');
    // Also inside a code block, which is closed before the line.
    const code = splitMessage(`\`\`\`sh\n${'echo hello world\n'.repeat(2_000)}\`\`\``);
    expect(code).toHaveLength(PARTS_MAX);
    expect(code[4]!.endsWith(`\n\`\`\`${CUT_NOTE}`)).toBe(true);
  });
});
