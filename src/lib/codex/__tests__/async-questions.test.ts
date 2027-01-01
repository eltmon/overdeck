/** PAN-8359: questions Codex asks without stopping, from the notification into a real database. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getAgentQuestion, endCodexQuestionsSince, insertAgentQuestion, insertCodexQuestion, listLiveAgentQuestions } from '../../overdeck/agent-question-records.js';
import { createConversation } from '../../overdeck/conversations.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../overdeck/infra.js';
import type { AppServerMessage } from '../app-server-manager.js';
import { asyncQuestionsOf, recordAsyncQuestions } from '../async-questions.js';

let home: string;
let oldHome: string | undefined;

beforeEach(() => {
  oldHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'pan-8359-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
});

afterEach(() => {
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

function asked(questions: unknown, item: Record<string, unknown> = {}, method = 'item/completed'): AppServerMessage {
  return { method, params: { threadId: 't', turnId: 'u', item: { type: 'agentMessage', id: 'call_1', text: 'A question', delivery: 'async', questions, ...item } } };
}

describe('asyncQuestionsOf', () => {
  it('takes the option that Codex marked as recommended, without the mark', () => {
    expect(asyncQuestionsOf(asked([{ title: ' Which color? ', options: ['Red', 'Blue (Recommended)', 'Green'] }])))
      .toEqual([{ callId: 'call_1', index: 0, title: 'Which color?', options: ['Red', 'Blue', 'Green'], recommended: 1 }]);
  });

  it('recommends the first option when none is marked, and nothing without options', () => {
    expect(asyncQuestionsOf(asked([{ title: 'A', options: ['Red', 'Blue'] }, { title: 'B', options: null }])))
      .toMatchObject([{ index: 0, recommended: 0 }, { index: 1, options: [], recommended: null }]);
  });

  it('drops double options, also when only one of them is marked', () => {
    expect(asyncQuestionsOf(asked([{ title: 'A', options: ['Red', 'Blue', 'Red', 'Blue (recommended)'] }])))
      .toMatchObject([{ options: ['Red', 'Blue'], recommended: 1 }]);
  });

  it('leaves out an entry without a title and keeps the place of the others', () => {
    expect(asyncQuestionsOf(asked([{ options: ['Red'] }, null, { title: 'B', options: [] }]))).toMatchObject([{ index: 2, title: 'B' }]);
  });

  it.each([
    ['the start of the item', asked([{ title: 'A', options: null }], {}, 'item/started')],
    ['a message without questions', asked(undefined)],
    ['an empty list', asked([])],
    ['a normal message', asked([{ title: 'A', options: null }], { delivery: null })],
    ['another item', asked([{ title: 'A', options: null }], { type: 'reasoning' })],
    ['a message without params', { method: 'item/completed' }],
  ])('finds nothing in %s', (_what, message) => {
    expect(asyncQuestionsOf(message)).toEqual([]);
  });
});

describe('recordAsyncQuestions', () => {
  it('stores each question of a call once, a long one without options too', () => {
    const conversation = createConversation({ name: 'plans', tmuxSession: 'conv-plans', cwd: '/w', issueId: 'PAN-1' });
    const long = 'x'.repeat(440);
    const message = asked([{ title: 'Which color?', options: ['Red (Recommended)', 'Blue'] }, { title: long, options: null }]);
    recordAsyncQuestions('conv-plans', message);
    recordAsyncQuestions('conv-plans', message);

    const base = { askerKind: 'conversation', askerId: conversation.name, issueId: 'PAN-1', status: 'open', source: 'codex', context: '', careful: false, allowFreeAnswer: true };
    const stored = listLiveAgentQuestions();
    expect(stored).toMatchObject([
      { ...base, title: 'Which color?', choices: [{ label: 'Red', effect: '' }, { label: 'Blue', effect: '' }], recommended: 0 },
      { ...base, title: long, choices: [], recommended: null },
    ]);
    expect(stored.every((q) => /^q-[0-9a-f]{8}$/.test(q.id))).toBe(true);
  });

  it('names the agent when no conversation asks', () => {
    recordAsyncQuestions('agent-pan-1', asked([{ title: 'A', options: null }]));
    expect(listLiveAgentQuestions()).toMatchObject([{ askerKind: 'agent', askerId: 'agent-pan-1', issueId: null, source: 'codex' }]);
  });

  it('does not open an answered or dismissed question again when the notification repeats', () => {
    const message = asked([{ title: 'A', options: null }]);
    recordAsyncQuestions('conv-plans', message);
    getOverdeckDatabase().exec("UPDATE agent_questions SET status = 'dismissed'");
    recordAsyncQuestions('conv-plans', message);
    expect(listLiveAgentQuestions()).toEqual([]);
  });

  it('returns after a failed write, with one warning that does not quote the question', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    recordAsyncQuestions('conv-plans', asked([{ title: 'first', options: null }]));
    getOverdeckDatabase().exec("CREATE TRIGGER full BEFORE INSERT ON agent_questions BEGIN SELECT RAISE(ABORT, 'no room for My secret plan'); END");

    expect(() => recordAsyncQuestions('conv-plans', asked([{ title: 'My secret plan', options: null }], { id: 'call_2' }))).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain('conv-plans');
    expect(String(warn.mock.calls[0])).not.toContain('secret plan');
    expect(listLiveAgentQuestions()).toHaveLength(1);
  });
});

describe('the rows', () => {
  const codex = (id: string, title: string, createdAtMs: number, askerId = 'plans') =>
    insertCodexQuestion({ id, askerKind: 'conversation', askerId, issueId: null, title, options: [], recommended: null, createdAtMs });
  const askedWithPanAsk = (id: string, title: string, createdAtMs: number) =>
    insertAgentQuestion({ id, askerKind: 'conversation', askerId: 'plans', issueId: null, title, context: 'c', choices: [], recommended: null, careful: false, link: null, allowFreeAnswer: true, createdAtMs });
  const statusOf = (id: string) => getAgentQuestion(id)?.status;

  it('replaces the open question with the same words from the same asker, and no other', () => {
    askedWithPanAsk('q-pan', 'Which color?', 1);
    codex('q-1', 'Which color?', 1);
    codex('q-2', 'Which size?', 2);
    codex('q-3', 'Which color?', 3, 'other');
    codex('q-4', 'Which color?', 4);
    expect(['q-pan', 'q-1', 'q-2', 'q-3', 'q-4'].map(statusOf)).toEqual(['open', 'resolved', 'open', 'open', 'open']);
    expect(getAgentQuestion('q-1')?.endedAtMs).toBe(4);
  });

  it('ends the Codex questions of one conversation from a time on', () => {
    askedWithPanAsk('q-pan', 'P', 20);
    codex('q-1', 'A', 9);
    codex('q-2', 'B', 10);
    codex('q-3', 'C', 11, 'other');
    endCodexQuestionsSince('plans', 10, 30);
    expect(['q-pan', 'q-1', 'q-2', 'q-3'].map(statusOf)).toEqual(['open', 'open', 'resolved', 'open']);
  });

  it('adds the source to a table from before and keeps its rows', () => {
    getOverdeckDatabase().exec(`
      CREATE TABLE agent_questions (id text PRIMARY KEY NOT NULL, asker_kind text NOT NULL, asker_id text NOT NULL, issue_id text, title text NOT NULL, context text NOT NULL, choices text NOT NULL, recommended integer, careful integer NOT NULL, link text, allow_free_answer integer NOT NULL, created_at integer NOT NULL, status text NOT NULL, answer text, answered_at integer, ended_at integer, last_error text, receipt text);
      INSERT INTO agent_questions (id, asker_kind, asker_id, title, context, choices, careful, allow_free_answer, created_at, status) VALUES ('q-old', 'conversation', 'plans', 'Old?', 'c', '[]', 0, 1, 1, 'open');
    `);
    expect(listLiveAgentQuestions()).toMatchObject([{ id: 'q-old', title: 'Old?', source: null }]);
    codex('q-new', 'New?', 2);
    expect(listLiveAgentQuestions()).toMatchObject([{ id: 'q-old', source: null }, { id: 'q-new', source: 'codex' }]);
  });
});
