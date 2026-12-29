/** PAN-7881: the `foreign_messages` door. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  claimForeignMessage,
  countLiveForeignMessages,
  deleteForeignMessagesEndedBefore,
  endForeignMessage,
  getForeignMessage,
  getForeignMessageSetting,
  insertForeignMessage,
  listEndedForeignMessages,
  listLiveForeignMessages,
  type NewForeignMessage,
  reopenForeignMessage,
  reopenInterruptedForeignMessages,
  repeatForeignMessage,
  replaceForeignMessageText,
  setForeignMessageSetting,
} from '../foreign-message-records.js';
import { closeOverdeckDatabase } from '../infra.js';

const T0 = Date.parse('2026-12-28T12:00:00.000Z');
const CLAIM = { editedText: null, answerFirst: false, nowMs: T0 };
const oldHome = process.env.OVERDECK_HOME;
let home: string;

function message(id: string, change: Partial<NewForeignMessage> = {}): NewForeignMessage {
  return {
    id, eventKey: `slack:T1:${id}`, kind: 'message', parentId: null, door: 'slack', payload: { channel: 'C1' },
    writerId: 'U2', writerName: 'Mia', placeKey: 'C1', placeLabel: '#dev', threadKey: 'C1:1', text: `text of ${id}`,
    target: { issueId: 'PAN-1', conversation: null, projectKey: null, projects: [] },
    context: { ownerName: 'Ed', quoted: null, thread: null, files: 0 }, answerFirst: false, arrivedAtMs: T0, ...change,
  };
}

beforeEach(() => {
  closeOverdeckDatabase();
  home = mkdtempSync(join(tmpdir(), 'pan-7881-records-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

describe('foreign message records', () => {
  it('stores a message once per event and lists the oldest first', () => {
    insertForeignMessage(message('b', { arrivedAtMs: T0 + 1 }));
    insertForeignMessage(message('a'));
    expect(() => insertForeignMessage(message('c', { eventKey: 'slack:T1:a' }))).toThrow();
    expect(listLiveForeignMessages().map(({ id }) => id)).toEqual(['a', 'b']);
    expect(getForeignMessage('a')).toMatchObject({ status: 'waiting', revision: 1, repeats: 1, payload: { channel: 'C1' }, target: { issueId: 'PAN-1' }, context: { ownerName: 'Ed' } });
  });

  it('lets one claim win, and none with an old revision', () => {
    insertForeignMessage(message('a'));
    expect(claimForeignMessage('a', 2, CLAIM)).toBe(false);
    expect(claimForeignMessage('a', 1, CLAIM)).toBe(true);
    expect(claimForeignMessage('a', 1, CLAIM)).toBe(false);
  });

  it('drops the edit when a claimed entry waits again', () => {
    insertForeignMessage(message('a'));
    claimForeignMessage('a', 1, { ...CLAIM, editedText: 'mine' });
    expect(getForeignMessage('a')?.editedText).toBe('mine');
    expect(reopenForeignMessage('a', 1, 'why')).toBe(true);
    expect(getForeignMessage('a')).toMatchObject({ status: 'waiting', editedText: null, lastError: 'why', revision: 1 });
  });

  it('raises the revision with a new text', () => {
    insertForeignMessage(message('a'));
    expect(replaceForeignMessageText('a', 1, 'new', 'changed')).toBe(false);
    claimForeignMessage('a', 1, CLAIM);
    expect(replaceForeignMessageText('a', 1, 'new', 'changed')).toBe(true);
    expect(getForeignMessage('a')).toMatchObject({ status: 'waiting', text: 'new', revision: 2 });
  });

  it('counts the same text again only for the same writer, thread and waiting entry', () => {
    insertForeignMessage(message('a'));
    const same = { door: 'slack', writerId: 'U2', threadKey: 'C1:1', text: 'text of a' };
    expect(repeatForeignMessage({ ...same, writerId: 'U3' })).toBeNull();
    expect(repeatForeignMessage({ ...same, threadKey: 'C1:2' })).toBeNull();
    expect(repeatForeignMessage(same)).toBe('a');
    expect(getForeignMessage('a')?.repeats).toBe(2);
    endForeignMessage('a', 1, 'waiting', { status: 'declined', nowMs: T0 });
    expect(repeatForeignMessage(same)).toBeNull();
  });

  it('counts messages but not answers', () => {
    insertForeignMessage(message('a'));
    insertForeignMessage(message('b', { writerId: 'U3' }));
    insertForeignMessage(message('c', { kind: 'answer', parentId: 'a' }));
    expect(countLiveForeignMessages('slack', 'U2')).toEqual({ all: 2, writer: 1 });
  });

  it('reopens an overdue delivery, except one that is still worked on', () => {
    for (const id of ['a', 'b', 'c']) insertForeignMessage(message(id));
    claimForeignMessage('a', 1, CLAIM);
    claimForeignMessage('b', 1, CLAIM);
    claimForeignMessage('c', 1, { ...CLAIM, nowMs: T0 + 10 });
    expect(reopenInterruptedForeignMessages(T0 + 5, new Set(['b']), 'cut off')).toBe(1);
    expect(listLiveForeignMessages().map(({ id, status }) => `${id} ${status}`)).toEqual(['a waiting', 'b sending', 'c sending']);
  });

  it('deletes ended entries after their time and keeps the waiting ones', () => {
    for (const id of ['a', 'b', 'c']) insertForeignMessage(message(id));
    endForeignMessage('a', 1, 'waiting', { status: 'declined', reason: 'no', nowMs: T0 });
    endForeignMessage('b', 1, 'waiting', { status: 'expired', nowMs: T0 + 10 });
    expect(listEndedForeignMessages(20).map(({ id }) => id)).toEqual(['b', 'a']);
    expect(deleteForeignMessagesEndedBefore(T0 + 5)).toBe(1);
    expect(getForeignMessage('a')).toBeNull();
    expect(getForeignMessage('c')).not.toBeNull();
  });

  it('keeps a setting', () => {
    expect(getForeignMessageSetting('k')).toBeNull();
    setForeignMessageSetting('k', '1');
    setForeignMessageSetting('k', '0');
    expect(getForeignMessageSetting('k')).toBe('0');
  });
});
