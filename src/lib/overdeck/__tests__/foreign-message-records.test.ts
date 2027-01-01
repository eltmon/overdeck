/** PAN-7881: the `foreign_messages` door. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  answerWithFilesKey,
  claimForeignMessage,
  countLiveForeignMessages,
  deleteForeignMessagesEndedBefore,
  endForeignMessage,
  failSentForeignMessage,
  foreignCommentStates,
  foreignWordsOn,
  getForeignMessage,
  getForeignMessageByEvent,
  getForeignMessageSetting,
  insertForeignMessage,
  insertPreparedMessage,
  keepForeignComments,
  listEndedForeignMessages,
  listForeignMessagesOfWriter,
  listLiveForeignMessages,
  livePreparedMessage,
  type NewForeignMessage,
  purgeForeignMessage,
  reopenForeignMessage,
  reopenInterruptedForeignMessages,
  repeatForeignMessage,
  replaceForeignMessageText,
  setForeignMessageFiles,
  setForeignMessageSetting,
} from '../foreign-message-records.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../infra.js';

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
  it('keeps the files of an answer and what arrived of them when it waits again (PAN-8250)', () => {
    const answerFiles = { key: 'k', names: ['fix.patch', '.env'], kept: ['fix.patch'] };
    insertForeignMessage(message('a', { kind: 'answer', eventKey: answerWithFilesKey('id-1'), context: { ownerName: 'Ed', quoted: null, thread: null, files: 2, answerFiles } }));
    expect(getForeignMessageByEvent('answer:files:id-1')?.context.answerFiles).toEqual(answerFiles);
    claimForeignMessage('a', 1, CLAIM);
    setForeignMessageFiles('a', { kept: ['fix.patch'], left: [{ name: '.env', why: 'secret' }] });
    reopenForeignMessage('a', 1, 'Not sent.');
    expect(getForeignMessage('a')).toMatchObject({ status: 'waiting', passedOn: { kept: ['fix.patch'], left: [{ name: '.env', why: 'secret' }] } });
  });

  it('keeps a prepared message in the place of the one before it, or not at all (PAN-8348)', () => {
    const prepared = (id: string, tieId = 'tie-1') => message(id, { kind: 'answer', context: { ownerName: 'Ed', quoted: null, thread: null, files: 0, prepared: { tieId, to: null } } });
    insertForeignMessage(message('answer', { kind: 'answer' }));
    expect(livePreparedMessage('tie-1')).toBeNull();
    expect(insertPreparedMessage(prepared('a'), null, T0)).toBe(true);
    insertPreparedMessage(prepared('other', 'tie-2'), null, T0);
    const before = livePreparedMessage('tie-1')!;
    expect(insertPreparedMessage(prepared('b'), before, T0)).toBe(true);
    expect([getForeignMessage('a')?.status, livePreparedMessage('tie-1')?.id, livePreparedMessage('tie-2')?.id]).toEqual(['withdrawn', 'b', 'other']);
    // `before` ended meanwhile.
    expect(insertPreparedMessage(prepared('c'), before, T0)).toBe(false);
    expect([getForeignMessage('c'), livePreparedMessage('tie-1')?.id]).toEqual([null, 'b']);
    claimForeignMessage('b', 1, CLAIM);
    expect(livePreparedMessage('tie-1')?.status).toBe('sending');
  });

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
    const same = { door: 'slack', writerId: 'U2', threadKey: 'C1:1', text: 'text of a', quoted: null };
    expect(repeatForeignMessage({ ...same, writerId: 'U3' })).toBeNull();
    expect(repeatForeignMessage({ ...same, threadKey: 'C1:2' })).toBeNull();
    expect(repeatForeignMessage(same)).toBe('a');
    expect(getForeignMessage('a')?.repeats).toBe(2);
    endForeignMessage('a', 1, 'waiting', { status: 'declined', nowMs: T0 });
    expect(repeatForeignMessage(same)).toBeNull();
  });

  it('counts a message with a quote again only for the same quote of the same writer (PAN-8023)', () => {
    const context = message('x').context;
    const same = { door: 'slack', writerId: 'U2', threadKey: 'C1:1', text: 'please answer', quoted: null };
    insertForeignMessage(message('known', { text: same.text, context: { ...context, quoted: 'one', quotedWriter: 'Mia' } }));
    insertForeignMessage(message('unknown', { text: same.text, context: { ...context, quoted: 'two', quotedWriter: null } }));
    insertForeignMessage(message('missing', { text: same.text, context: { ...context, quoteMissing: true } }));
    expect(repeatForeignMessage(same)).toBeNull();
    expect(repeatForeignMessage({ ...same, quoted: 'one', quotedWriter: 'Bo' })).toBeNull();
    expect(repeatForeignMessage({ ...same, quoted: 'one', quotedWriter: 'Mia' })).toBe('known');
    expect(repeatForeignMessage({ ...same, quoted: 'two', quotedWriter: null })).toBe('unknown');
    insertForeignMessage(message('linear', { text: same.text, context: { ...context, quoted: 'three' } }));
    expect(repeatForeignMessage({ ...same, quoted: 'three' })).toBe('linear');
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

  it('lists what one writer sent to one door, oldest first, also what has ended (PAN-7885)', () => {
    insertForeignMessage(message('b', { arrivedAtMs: T0 + 1 }));
    insertForeignMessage(message('a'));
    insertForeignMessage(message('other-writer', { writerId: 'U3' }));
    insertForeignMessage(message('other-door', { door: 'team' }));
    endForeignMessage('a', 1, 'waiting', { status: 'declined', nowMs: T0 });
    expect(listForeignMessagesOfWriter('slack', 'U2').map(({ id, status }) => `${id} ${status}`)).toEqual(['a declined', 'b waiting']);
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

  it('stores a failed delivery for a sent entry only, which is then the last one that ended (PAN-8439)', () => {
    insertForeignMessage(message('a'));
    expect(failSentForeignMessage('slack:T1:a', 'Not delivered.', T0 + 5)).toBe(false);
    claimForeignMessage('a', 1, CLAIM);
    expect(failSentForeignMessage('slack:T1:a', 'Not delivered.', T0 + 5)).toBe(false);
    expect(getForeignMessage('a')).toMatchObject({ status: 'sending', reason: null, endedAtMs: null });
    endForeignMessage('a', 1, 'sending', { status: 'sent', nowMs: T0 });
    expect(failSentForeignMessage('slack:T1:a', 'Not delivered.', T0 + 5)).toBe(true);
    expect(getForeignMessage('a')).toMatchObject({ status: 'sent', reason: 'Not delivered.', endedAtMs: T0 + 5 });
  });

  it('keeps what was said of the files, whatever the status, and the last write wins', () => {
    insertForeignMessage(message('a'));
    expect(getForeignMessage('a')?.passedOn).toBeNull();
    setForeignMessageFiles('a', { kept: ['shot.png'], left: [] });
    claimForeignMessage('a', 1, CLAIM);
    endForeignMessage('a', 1, 'sending', { status: 'sent', nowMs: T0 });
    setForeignMessageFiles('a', { kept: [], left: [{ name: 'shot.png', why: 'no_images' }] });
    expect(listEndedForeignMessages(1)[0]?.passedOn).toEqual({ kept: [], left: [{ name: 'shot.png', why: 'no_images' }] });
  });

  it('takes no names of files for an entry whose account was disconnected while it was sent (PAN-8405)', () => {
    insertForeignMessage(message('a'));
    claimForeignMessage('a', 1, CLAIM);
    expect(purgeForeignMessage('a', T0)).toBe(true);
    setForeignMessageFiles('a', { kept: ['shot.png'], left: [] });
    expect(reopenForeignMessage('a', 1, 'Not sent.')).toBe(false);
    expect(getForeignMessage('a')).toMatchObject({ status: 'disconnected', text: '', payload: {}, passedOn: null, lastError: null });
    expect(purgeForeignMessage('a', T0)).toBe(false);
  });

  it('adds the column for the files to a table from before, and keeps its rows', () => {
    const db = getOverdeckDatabase();
    db.exec('CREATE TABLE `foreign_messages` (`id` text PRIMARY KEY NOT NULL, `event_key` text NOT NULL UNIQUE, `kind` text NOT NULL, `parent_id` text, `door` text NOT NULL, `payload` text NOT NULL, `writer_id` text NOT NULL, `writer_name` text, `place_key` text NOT NULL, `place_label` text NOT NULL, `thread_key` text NOT NULL, `target` text NOT NULL, `text` text NOT NULL, `context` text, `edited_text` text, `reason` text, `answer_first` integer NOT NULL, `status` text NOT NULL, `revision` integer NOT NULL, `repeats` integer NOT NULL, `arrived_at` integer NOT NULL, `claimed_at` integer, `ended_at` integer, `last_error` text)');
    db.prepare("INSERT INTO foreign_messages VALUES ('old', 'e', 'message', NULL, 'slack', '{}', 'U2', 'Mia', 'C1', '#dev', 't', '{}', 'from before', NULL, NULL, NULL, 0, 'waiting', 1, 1, ?, NULL, NULL, NULL)").run(T0);

    expect(getForeignMessage('old')).toMatchObject({ text: 'from before', passedOn: null });
    setForeignMessageFiles('old', { kept: ['a.txt'], left: [] });
    insertForeignMessage(message('new'));
    expect(getForeignMessage('old')?.passedOn).toEqual({ kept: ['a.txt'], left: [] });
    expect(listLiveForeignMessages()).toHaveLength(2);
  });

  it('keeps a setting', () => {
    expect(getForeignMessageSetting('k')).toBeNull();
    setForeignMessageSetting('k', '1');
    setForeignMessageSetting('k', '0');
    expect(getForeignMessageSetting('k')).toBe('0');
  });
});

describe('the comments of the messages (PAN-7937)', () => {
  const ref = (key: string, issueId = 'PAN-1') => ({ key, issueId });
  const states = (...keys: string[]) => Object.fromEntries(foreignCommentStates(keys));

  it('holds a comment until its message was approved, and then gives the approved words', () => {
    for (const id of ['a', 'b', 'c']) {
      insertForeignMessage(message(id));
      keepForeignComments([ref(`github:${id}`)], id);
    }
    keepForeignComments([ref('github:none')], null);
    expect(states('github:a', 'github:none', 'github:unknown')).toEqual({ 'github:a': { kind: 'held' }, 'github:none': { kind: 'held' } });

    claimForeignMessage('a', 1, { ...CLAIM, editedText: 'mine' });
    expect(states('github:a')).toEqual({ 'github:a': { kind: 'approved', text: 'mine' } });
    reopenForeignMessage('a', 1, 'why');
    expect(states('github:a')).toEqual({ 'github:a': { kind: 'held' } });

    claimForeignMessage('b', 1, CLAIM);
    endForeignMessage('b', 1, 'sending', { status: 'sent', nowMs: T0 });
    endForeignMessage('c', 1, 'waiting', { status: 'declined', nowMs: T0 });
    expect(states('github:b', 'github:c')).toEqual({ 'github:b': { kind: 'approved', text: 'text of b' }, 'github:c': { kind: 'held' } });
  });

  it('gives a refused comment its entry later, and never changes an entry', () => {
    for (const id of ['a', 'b']) insertForeignMessage(message(id));
    endForeignMessage('a', 1, 'waiting', { status: 'sent', nowMs: T0 });
    keepForeignComments([ref('github:1')], null);
    keepForeignComments([ref('github:1')], 'a');
    keepForeignComments([ref('github:1')], 'b');
    keepForeignComments([ref('github:1')], null);
    expect(states('github:1')).toEqual({ 'github:1': { kind: 'approved', text: 'text of a' } });
  });

  it('keeps the comment of a deleted entry without its text and its name', () => {
    for (const id of ['a', 'b']) {
      insertForeignMessage(message(id));
      keepForeignComments([ref(`github:${id}`)], id);
    }
    endForeignMessage('a', 1, 'waiting', { status: 'sent', nowMs: T0 });
    endForeignMessage('b', 1, 'waiting', { status: 'declined', nowMs: T0 });
    expect(deleteForeignMessagesEndedBefore(T0 + 1)).toBe(2);
    expect(states('github:a', 'github:b')).toEqual({ 'github:a': { kind: 'forgotten' }, 'github:b': { kind: 'held' } });
    expect(getOverdeckDatabase().prepare('SELECT * FROM foreign_message_comments ORDER BY comment_key').all()).toEqual([
      { comment_key: 'github:a', issue_id: 'PAN-1', entry_id: 'a', was_approved: 1 },
      { comment_key: 'github:b', issue_id: 'PAN-1', entry_id: 'b', was_approved: 0 },
    ]);
  });

  it('says whether an issue has words of others beside the own entry', () => {
    expect(foreignWordsOn('PAN-1', null)).toBe('none');
    insertForeignMessage(message('own'));
    keepForeignComments([ref('linear:own')], 'own');
    claimForeignMessage('own', 1, CLAIM);
    expect(foreignWordsOn('PAN-1', 'own')).toBe('none');
    expect(foreignWordsOn('pan-1', null)).toBe('approved');
    expect(foreignWordsOn('PAN-2', null)).toBe('none');

    keepForeignComments([ref('linear:refused')], null);
    expect(foreignWordsOn('PAN-1', 'own')).toBe('held');
    expect(foreignWordsOn('PAN-1', null)).toBe('held');
  });

  it('counts the own entry when the owner changed its words, and a deleted one by what was decided', () => {
    for (const id of ['own', 'old']) {
      insertForeignMessage(message(id));
      keepForeignComments([ref(`linear:${id}`, id === 'own' ? 'PAN-1' : 'PAN-2')], id);
    }
    claimForeignMessage('own', 1, { ...CLAIM, editedText: 'mine' });
    expect(foreignWordsOn('PAN-1', 'own')).toBe('approved');
    endForeignMessage('old', 1, 'waiting', { status: 'sent', nowMs: T0 });
    deleteForeignMessagesEndedBefore(T0 + 1);
    expect(foreignWordsOn('PAN-2', null)).toBe('approved');
  });
});
