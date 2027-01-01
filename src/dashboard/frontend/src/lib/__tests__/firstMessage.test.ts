import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FIRST_MESSAGE_MAX_AGE_MS,
  firstMessageSaved,
  firstMessageText,
  forgetFirstMessage,
  readFirstMessage,
  rememberFirstMessage,
  resetFirstMessages,
  type FirstMessageRecord,
} from '../firstMessage';

const KEY = 'overdeck:first-message:';

function storedKeys(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(KEY)) keys.push(key);
  }
  return keys;
}

describe('firstMessage record', () => {
  beforeEach(() => {
    localStorage.clear();
    resetFirstMessages();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetFirstMessages();
  });

  it('stores multiline text and reads it back after a simulated page load', () => {
    const text = 'line one\nline two\n  line three';
    rememberFirstMessage({ name: 'conv-a' }, { text: `  ${text}\n` });
    expect(readFirstMessage('conv-a')?.body).toBe(text);

    resetFirstMessages();
    expect(readFirstMessage('conv-a')?.body).toBe(text);
    expect(readFirstMessage('conv-b')).toBeNull();
  });

  it('keeps the created row timestamp when the create response has one', () => {
    rememberFirstMessage({ name: 'conv-a', createdAt: '2026-12-23T10:00:00.000Z' }, { text: 'hello' });
    expect(readFirstMessage('conv-a')?.createdAt).toBe('2026-12-23T10:00:00.000Z');
  });

  it('remembers after a page load whether the server keeps the message (PAN-8248)', () => {
    rememberFirstMessage({ name: 'conv-a', startWait: null }, { text: 'hello' });
    rememberFirstMessage({ name: 'conv-b' }, { text: 'hello' });
    resetFirstMessages();
    expect(readFirstMessage('conv-a')?.kept).toBe(true);
    expect(readFirstMessage('conv-b')).not.toHaveProperty('kept');
  });

  it('stores nothing for empty input', () => {
    rememberFirstMessage({ name: 'conv-a' }, { text: '   \n ' });
    rememberFirstMessage({ name: 'conv-b' }, {});
    expect(readFirstMessage('conv-a')).toBeNull();
    expect(readFirstMessage('conv-b')).toBeNull();
    expect(storedKeys()).toEqual([]);
  });

  it('rewrites draft attachment paths to the moved paths', () => {
    rememberFirstMessage(
      { name: 'conv-a', attachments: ['/conv/a/shot.png', '/conv/a/doc.txt'] },
      {
        text: 'See /drafts/x/shot.png and again /drafts/x/shot.png',
        attachments: ['/drafts/x/shot.png', '/drafts/x/doc.txt'],
      },
    );
    const record = readFirstMessage('conv-a');
    expect(record).not.toBeNull();
    const text = firstMessageText(record!);
    expect(text).toBe('@/conv/a/shot.png\n@/conv/a/doc.txt\nSee /conv/a/shot.png and again /conv/a/shot.png');
    expect(text).not.toContain('/drafts/');
  });

  it('stores a record with attachments and no text', () => {
    rememberFirstMessage({ name: 'conv-a', attachments: ['/conv/a/shot.png'] }, { text: '' });
    const record = readFirstMessage('conv-a');
    expect(record?.body).toBe('');
    expect(firstMessageText(record!)).toBe('@/conv/a/shot.png');
  });

  it('returns the same object on every read', () => {
    rememberFirstMessage({ name: 'conv-a' }, { text: 'hello' });
    expect(readFirstMessage('conv-a')).toBe(readFirstMessage('conv-a'));
    resetFirstMessages();
    const first = readFirstMessage('conv-a');
    expect(first).not.toBeNull();
    expect(readFirstMessage('conv-a')).toBe(first);
  });

  it('does not cache a miss, so a record written later by another window is found', () => {
    expect(readFirstMessage('conv-a')).toBeNull();
    localStorage.setItem(
      `${KEY}conv-a`,
      JSON.stringify({ body: 'from a pane window', attachments: [], createdAt: new Date().toISOString() }),
    );
    expect(readFirstMessage('conv-a')?.body).toBe('from a pane window');
  });

  it('returns null for a malformed stored value', () => {
    localStorage.setItem(`${KEY}conv-a`, '{not json');
    localStorage.setItem(`${KEY}conv-b`, JSON.stringify({ body: 3 }));
    expect(readFirstMessage('conv-a')).toBeNull();
    expect(readFirstMessage('conv-b')).toBeNull();
  });

  it('keeps working in memory when localStorage.setItem throws', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(() => rememberFirstMessage({ name: 'conv-a' }, { text: 'hello\nthere' })).not.toThrow();
    expect(readFirstMessage('conv-a')?.body).toBe('hello\nthere');
  });

  it('forgets a record from memory and storage and notifies only when it held one', () => {
    rememberFirstMessage({ name: 'conv-a' }, { text: 'hello' });
    forgetFirstMessage('conv-a');
    expect(readFirstMessage('conv-a')).toBeNull();
    expect(storedKeys()).toEqual([]);
    expect(() => forgetFirstMessage('conv-a')).not.toThrow();
  });

  it('sweeps stored records older than 7 days and unparseable ones when another is stored', () => {
    const old = new Date(Date.now() - FIRST_MESSAGE_MAX_AGE_MS - 60_000).toISOString();
    const fresh = new Date(Date.now() - 60_000).toISOString();
    localStorage.setItem(`${KEY}old`, JSON.stringify({ body: 'old', attachments: [], createdAt: old }));
    localStorage.setItem(`${KEY}fresh`, JSON.stringify({ body: 'fresh', attachments: [], createdAt: fresh }));
    localStorage.setItem(`${KEY}broken`, 'nope');
    localStorage.setItem('conv-draft:other', 'unrelated');

    rememberFirstMessage({ name: 'new' }, { text: 'new' });

    expect(localStorage.getItem(`${KEY}old`)).toBeNull();
    expect(localStorage.getItem(`${KEY}broken`)).toBeNull();
    expect(localStorage.getItem(`${KEY}fresh`)).not.toBeNull();
    expect(localStorage.getItem(`${KEY}new`)).not.toBeNull();
    expect(localStorage.getItem('conv-draft:other')).toBe('unrelated');
  });
});

describe('firstMessageSaved', () => {
  const record: FirstMessageRecord = {
    body: 'Fix the login bug.\n\nThen   run the tests.',
    attachments: [],
    createdAt: '2026-12-23T10:00:00.000Z',
  };

  it('matches a user row with the same text', () => {
    expect(firstMessageSaved(record, [{ role: 'user', text: record.body }])).toBe(true);
  });

  it('matches a user row with different whitespace', () => {
    expect(firstMessageSaved(record, [{ role: 'user', text: 'Fix the login bug. Then run the tests.\n' }])).toBe(true);
  });

  it('matches a user row that wraps the text in added context', () => {
    const wrapped = `<context>\nproject: overdeck\n</context>\n\n${record.body}\n\nUse the Read tool to view attachments.`;
    expect(firstMessageSaved(record, [{ role: 'user', text: wrapped }])).toBe(true);
  });

  it('matches an attachments-only record by one attachment path', () => {
    const attachmentsOnly: FirstMessageRecord = { body: '', attachments: ['/conv/a/shot.png'], createdAt: record.createdAt };
    expect(firstMessageSaved(attachmentsOnly, [{ role: 'user', text: '@/conv/a/shot.png' }])).toBe(true);
    expect(firstMessageSaved(attachmentsOnly, [{ role: 'user', text: 'something else' }])).toBe(false);
  });

  it('matches a skill the server converted for the harness (PAN-7868)', () => {
    const skill: FirstMessageRecord = { body: '/docx the report', attachments: [], createdAt: record.createdAt };
    expect(firstMessageSaved(skill, [{ role: 'user', text: '$docx the report' }])).toBe(true);
    expect(firstMessageSaved(skill, [{ role: 'user', text: 'Use the docx skill. the report' }])).toBe(true);
    expect(firstMessageSaved(skill, [{ role: 'user', text: '$xlsx the report' }])).toBe(false);
  });

  it('does not match an unrelated user row', () => {
    expect(firstMessageSaved(record, [{ role: 'user', text: 'Something else entirely' }])).toBe(false);
  });

  it('does not match an assistant row that quotes the text', () => {
    expect(firstMessageSaved(record, [{ role: 'assistant', text: `You asked: ${record.body}` }])).toBe(false);
  });
});
