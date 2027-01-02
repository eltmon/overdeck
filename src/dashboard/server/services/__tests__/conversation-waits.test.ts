/** PAN-8481: what holds the turn of a conversation, also of one whose session ended at a question. The reads are fakes, and the questions asked without stopping are in a real database. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { claimAgentQuestion, endAgentQuestion, insertCodexQuestion, markAgentQuestionReceived } from '../../../../lib/overdeck/agent-question-records.js';
import { archiveConversation, createConversation, type LegacyConversation, markConversationEnded } from '../../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { createChatAskSources, type PendingAsk } from '../chat-ask-sources.js';
import { type ConversationWaitDeps, hasOpenQuestion, pendingAsksOf } from '../conversation-waits.js';

const ask = (ref: string): PendingAsk => ({ kind: 'question', ref, questions: [] });

let found: PendingAsk[];
let alive: boolean;
let row: LegacyConversation | null;
let transcript: string | null;
let scans: number;
const deps: ConversationWaitDeps = {
  read: async () => found,
  conversation: () => row,
  sessionAlive: async () => alive,
  transcript: async () => transcript,
  questionsIn: async () => {
    scans += 1;
    return 1;
  },
};

beforeEach(() => {
  [found, alive, transcript, scans] = [[], true, '/transcript.jsonl', 0];
  row = { name: 'otter', clearedToConvId: null } as LegacyConversation;
});

describe('pendingAsksOf', () => {
  it('counts what holds the turn, and no question that was asked without stopping', async () => {
    found = [ask('toolu_1'), ask('agent-question:q-1'), { kind: 'permission', ref: 'sha256:ab', tool: 'Bash', details: 'ls', cut: false }];
    expect(await pendingAsksOf('otter', deps)).toBe(2);
    found = [ask('agent-question:q-1')];
    expect([await pendingAsksOf('otter', deps), scans]).toEqual([0, 0]);
  });

  it('counts the question that an ended session left in its transcript', async () => {
    alive = false;
    expect(await pendingAsksOf('otter', deps)).toBe(1);
  });

  it('reads no transcript of a conversation that was cleared, is unknown or has none', async () => {
    alive = false;
    transcript = null;
    expect(await pendingAsksOf('otter', deps)).toBe(0);
    transcript = '/transcript.jsonl';
    row = { name: 'otter', clearedToConvId: 7 } as LegacyConversation;
    expect(await pendingAsksOf('otter', deps)).toBe(0);
    row = null;
    expect([await pendingAsksOf('otter', deps), scans]).toEqual([0, 0]);
  });

  it('throws when the questions cannot be read', async () => {
    await expect(pendingAsksOf('otter', { ...deps, read: async () => Promise.reject(new Error('unreadable')) })).rejects.toThrow('unreadable');
  });
});

describe('the questions in the database', () => {
  let home: string;
  let oldHome: string | undefined;
  beforeEach(() => {
    oldHome = process.env.OVERDECK_HOME;
    home = mkdtempSync(join(tmpdir(), 'pan-8481-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    for (const name of ['otter', 'badger']) {
      createConversation({ name, tmuxSession: `conv-${name}`, cwd: home, harness: 'codex', model: 'gpt-5.5' });
      markConversationEnded(name);
      insertCodexQuestion({ id: `q-${name}`, askerKind: 'conversation', askerId: name, issueId: null, title: 'Which color?', options: ['Blue', 'Green'], recommended: 0, createdAtMs: 1_000 });
    }
  });
  afterEach(() => {
    closeOverdeckDatabase();
    if (oldHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  });
  const refs = async (name: string): Promise<string[]> => (await createChatAskSources('a test').read({ kind: 'conversation', name, issueId: null }, [])).map(({ ref }) => ref);

  it('an ended conversation still asks its own, and an archived one asks nothing', async () => {
    expect(await refs('otter')).toEqual(['agent-question:q-otter']);
    archiveConversation('otter');
    expect(await refs('otter')).toEqual([]);
    expect(await refs('badger')).toEqual(['agent-question:q-badger']);
  });

  it('one whose answer is on its way is not asked any more, but still open until it arrived', async () => {
    claimAgentQuestion('q-otter', 'Blue', 2_000);
    expect([await refs('otter'), hasOpenQuestion('otter')]).toEqual([[], true]);
    markAgentQuestionReceived('q-otter', 3_000);
    expect(hasOpenQuestion('otter')).toBe(false);
    endAgentQuestion('q-badger', 'dismissed', 3_000);
    expect(hasOpenQuestion('badger')).toBe(false);
  });
});
