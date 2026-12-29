/** PAN-7204 WI-2: the message origins door. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createConversation } from '../conversations.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../infra.js';
import { firstRecordedSenderAt, forgetMessageOrigin, lastSentAt, matchMessageOrigins, pruneMessageOrigins, recordMessageOrigin } from '../message-origins.js';

const T0 = Date.parse('2026-12-24T04:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const UUID_ID = '7a3c1f2e-90ab-4cde-8f01-23456789abcd';
let home: string;

const message = (id: string, text: string, at: number) => ({ id, text, createdAt: new Date(at).toISOString() });
const send = (text: string, sender: string, now: number, session = 'conv-a') =>
  recordMessageOrigin({ session, text, origin: 'agent', sender, now });
const rowCount = () => getOverdeckDatabase().prepare('SELECT COUNT(*) AS n FROM message_origins').get<{ n: number }>()!.n;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7204-origins-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('recordMessageOrigin', () => {
  it('stores the title of a conversation, its name without one, and the id of an agent', () => {
    createConversation({ name: 'lead', tmuxSession: 'conv-lead', cwd: home, harness: 'claude-code', title: 'Lead the epic' });
    createConversation({ name: 'plain', tmuxSession: 'conv-plain', cwd: home, harness: 'claude-code' });
    send('one', 'conv-lead', T0);
    send('two', 'conv-plain', T0);
    send('three', 'agent-pan-1', T0);
    const found = matchMessageOrigins('conv-a', [message('1', 'one', T0), message('2', 'two', T0), message('3', 'three', T0)]);
    expect([...found.values()].map((record) => record.senderName).sort()).toEqual(['Lead the epic', 'agent-pan-1', 'plain']);
  });

  it('keeps a given sender name and stores nothing for an empty preview', () => {
    recordMessageOrigin({ session: 'conv-a', text: 'Changes requested', origin: 'agent', sender: null, senderName: 'Review', now: T0 });
    expect(send('  \n ', 'agent-pan-1', T0)).toBeNull();
    expect(rowCount()).toBe(1);
    expect(matchMessageOrigins('conv-a', [message('1', 'Changes requested', T0)]).get('1')).toEqual({ origin: 'agent', senderName: 'Review', sentAtMs: T0 });
  });
});

describe('lastSentAt (PAN-7651)', () => {
  it('finds the newest send of the same text to the same session after the moment', () => {
    send('Go on', 'agent-pan-1', T0);
    send('Go on', 'agent-pan-1', T0 + HOUR);
    send('Something else', 'agent-pan-1', T0 + 2 * HOUR);
    send('Go on', 'agent-pan-1', T0 + 3 * HOUR, 'conv-b');
    expect(lastSentAt('conv-a', 'Go on', T0)).toBe(T0 + HOUR);
    expect(lastSentAt('conv-a', 'Go on', T0 + HOUR)).toBeNull();
    matchMessageOrigins('conv-a', [message('m1', 'Go on', T0 + HOUR)]);
    expect(lastSentAt('conv-a', 'Go on', T0), 'also when its message is in the transcript').toBe(T0 + HOUR);
  });

  it('does not find a delivery that did not happen', () => {
    forgetMessageOrigin(send('Go on', 'agent-pan-1', T0)!);
    expect(lastSentAt('conv-a', 'Go on', T0)).toBeNull();
  });
});

describe('matchMessageOrigins', () => {
  it('matches the wrapped transcript text and answers the same later', () => {
    send('Rebase\nand test', 'agent-pan-1', T0);
    const landed = [message('m1', '<pasted_content id="1">\nRebase\nand test\n</pasted_content id="1">', T0 + 900)];
    const expected = new Map([['m1', { origin: 'agent', senderName: 'agent-pan-1', sentAtMs: T0 }]]);
    expect(matchMessageOrigins('conv-a', landed)).toEqual(expected);
    expect(matchMessageOrigins('conv-a', landed)).toEqual(expected);
  });

  it('gives two identical texts their own sender when read newest first in two calls', () => {
    send('Please continue', 'agent-first', T0);
    send('Please continue', 'agent-second', T0 + HOUR);
    expect(matchMessageOrigins('conv-a', [message('m2', 'Please continue', T0 + HOUR + 500)]).get('m2')?.senderName).toBe('agent-second');
    expect(matchMessageOrigins('conv-a', [message('m1', 'Please continue', T0 + 500)]).get('m1')?.senderName).toBe('agent-first');
  });

  it('gives two identical texts their own sender when read together', () => {
    send('Please continue', 'agent-first', T0);
    send('Please continue', 'agent-second', T0 + HOUR);
    const found = matchMessageOrigins('conv-a', [message('m1', 'Please continue', T0 + 500), message('m2', 'Please continue', T0 + HOUR + 500)]);
    expect(found.get('m1')?.senderName).toBe('agent-first');
    expect(found.get('m2')?.senderName).toBe('agent-second');
  });

  it('uses one record for one message only', () => {
    send('Please continue', 'agent-first', T0);
    const found = matchMessageOrigins('conv-a', [message('m1', 'Please continue', T0), message('m2', 'Please continue', T0 + 1000)]);
    expect([...found.keys()]).toEqual(['m2']);
  });

  it('finds a UUID id under another session, but not a counter id', () => {
    send('to a fork', 'agent-pan-1', T0);
    send('to a counter', 'agent-pan-1', T0);
    const parent = [message(UUID_ID, 'to a fork', T0), message('msg-12', 'to a counter', T0)];
    expect(matchMessageOrigins('conv-a', parent).size).toBe(2);
    expect([...matchMessageOrigins('conv-fork', parent).keys()]).toEqual([UUID_ID]);
  });

  it('does not give a counter id the sender of an older transcript of the same session', () => {
    send('kickoff', 'agent-pan-1', T0);
    const old = message('kimi-user-1', 'kickoff', T0);
    expect(matchMessageOrigins('conv-a', [old]).size).toBe(1);

    const next = message('kimi-user-1', 'my own words', T0 + DAY);
    expect(matchMessageOrigins('conv-a', [next]).size).toBe(0);
    send('my own words', 'agent-pan-2', T0 + DAY);
    expect(matchMessageOrigins('conv-a', [next]).get('kimi-user-1')?.senderName).toBe('agent-pan-2');
    expect(matchMessageOrigins('conv-a', [old]).get('kimi-user-1')?.senderName).toBe('agent-pan-1');
  });

  it('does not match a free record of another session', () => {
    send('hello', 'agent-pan-1', T0, 'conv-b');
    expect(matchMessageOrigins('conv-a', [message('m1', 'hello', T0)]).size).toBe(0);
  });

  it.each([
    ['24 hours before', -DAY, 1],
    ['more than 24 hours before', -DAY - 1, 0],
    ['5 seconds after', 5_000, 1],
    ['more than 5 seconds after', 5_001, 0],
  ])('handles a record sent %s the message', (_name, offset, matches) => {
    send('hello', 'agent-pan-1', T0 + offset);
    expect(matchMessageOrigins('conv-a', [message('m1', 'hello', T0)]).size).toBe(matches);
  });

  it('matches a long list in one call and ignores messages it cannot place', () => {
    for (let i = 0; i < 200; i++) send(`text ${i}`, `agent-${i}`, T0 + i);
    const messages = Array.from({ length: 200 }, (_, i) => message(`m${i}`, `text ${i}`, T0 + i));
    const found = matchMessageOrigins('conv-a', [...messages, { id: 'bad', text: 'text 1', createdAt: 'unknown' }, message('empty', '', T0)]);
    expect(found.size).toBe(200);
    expect(found.get('m137')?.senderName).toBe('agent-137');
  });
});

describe('forget and prune', () => {
  it('forgets a record that was never matched and keeps a matched one', () => {
    const free = send('one', 'agent-pan-1', T0)!;
    const matched = send('two', 'agent-pan-1', T0)!;
    matchMessageOrigins('conv-a', [message('m2', 'two', T0)]);
    forgetMessageOrigin(free);
    forgetMessageOrigin(matched);
    expect(matchMessageOrigins('conv-a', [message('m1', 'one', T0), message('m2', 'two', T0)]).size).toBe(1);
  });

  it('deletes unmatched records older than 30 days and preserves the others', () => {
    send('the first of all', 'agent-pan-1', T0);
    send('old and free', 'agent-pan-1', T0);
    send('old and matched', 'agent-pan-1', T0);
    matchMessageOrigins('conv-a', [message('m1', 'old and matched', T0)]);
    send('new and free', 'agent-pan-1', T0 + 1);
    pruneMessageOrigins(T0 + 30 * DAY + 1);
    const left = getOverdeckDatabase().prepare('SELECT preview FROM message_origins ORDER BY id').all<{ preview: string }>();
    // The first one says since when senders are recorded.
    expect(left.map((row) => row.preview)).toEqual(['the first of all', 'old and matched', 'new and free']);
    expect(firstRecordedSenderAt()).toBe(new Date(T0).toISOString());
  });
});
