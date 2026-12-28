/** PAN-7712 WI-1: a message wakes the settled thread, whatever settled it. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createConversation } from '../conversations.js';
import { EMPTY_CONVERSATION_TRIAGE, getConversationTriage, listIdleClocks, settleConversation, type SettleReason } from '../conversation-triage-store.js';
import { onConversationsWoken, wakeConversation } from '../conversation-wake.js';
import { closeOverdeckDatabase } from '../infra.js';

const MERGED_AT = Date.parse('2026-12-27T18:46:42.000Z');
const WROTE_AT = Date.parse('2026-12-27T19:44:17.000Z');
let home: string;

const create = (name: string, parentName?: string) =>
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: home, harness: 'claude-code', ...(parentName ? { parentName } : {}) });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7712-wake-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('wakeConversation', () => {
  it.each<[string, SettleReason]>([
    ["the operator's case: a merge at 18:46, a message at 19:44", 'merge'],
    ['settled by hand', 'manual'],
    ['settled because nobody touched it', 'idle'],
  ])('%s', (_case, reason) => {
    create('lead');
    settleConversation('lead', reason, MERGED_AT);

    expect(wakeConversation('conv-lead', WROTE_AT)).toEqual(['lead']);

    expect(getConversationTriage('lead')).toEqual(EMPTY_CONVERSATION_TRIAGE);
    expect(listIdleClocks().get('lead')?.idleResetAtMs).toBe(WROTE_AT);
  });

  it('wakes the settled root of a handoff successor', () => {
    create('lead');
    create('successor', 'lead');
    settleConversation('lead', 'merge', MERGED_AT);

    expect(wakeConversation('conv-successor', WROTE_AT)).toEqual(['lead']);
    expect(getConversationTriage('lead')?.settledAt).toBeNull();
  });

  it('names both rows when the successor was settled too', () => {
    create('lead');
    create('successor', 'lead');
    settleConversation('lead', 'merge', MERGED_AT);
    settleConversation('successor', 'merge', MERGED_AT);

    expect(wakeConversation('successor', WROTE_AT)).toEqual(['successor', 'lead']);
  });

  it('changes nothing and tells nobody for an unknown session or an open conversation', () => {
    create('open');
    const listener = vi.fn();
    const stop = onConversationsWoken(listener);

    expect(wakeConversation('agent-pan-1', WROTE_AT)).toEqual([]);
    expect(wakeConversation('conv-open', WROTE_AT)).toEqual([]);

    expect(listener).not.toHaveBeenCalled();
    expect(listIdleClocks().get('open')?.idleResetAtMs).toBeNull();
    stop();
  });

  it('tells the listeners which rows changed, until they stop listening', () => {
    create('lead');
    settleConversation('lead', 'merge', MERGED_AT);
    const listener = vi.fn();
    const stop = onConversationsWoken(listener);

    wakeConversation('lead', WROTE_AT);
    expect(listener.mock.calls).toEqual([[['lead']]]);

    stop();
    settleConversation('lead', 'merge', WROTE_AT);
    wakeConversation('lead', WROTE_AT + 1);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('never throws: a listener that fails does not hide the wake from the caller or the other listeners', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    create('lead');
    settleConversation('lead', 'merge', MERGED_AT);
    const other = vi.fn();
    const stops = [onConversationsWoken(() => { throw new Error('no event store'); }), onConversationsWoken(other)];

    expect(wakeConversation('lead', WROTE_AT)).toEqual(['lead']);
    expect(other).toHaveBeenCalledWith(['lead']);
    for (const stop of stops) stop();
  });
});
