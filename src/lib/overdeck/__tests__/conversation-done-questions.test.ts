/** PAN-7734 WI-2: what is stored of the questions that were marked Done. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listDoneQuestions, markQuestionsDone } from '../conversation-done-questions.js';
import { markAnswersSeen } from '../conversation-seen-answers.js';
import { createConversation } from '../conversations.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../infra.js';

const stored = () => getOverdeckDatabase().prepare('SELECT COUNT(*) AS n FROM conversation_done_questions').get<{ n: number }>()?.n;

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7734-done-'));
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
  for (const name of ['a', 'b']) createConversation({ name, tmuxSession: `conv-${name}`, cwd: home });
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('markQuestionsDone', () => {
  it('stores each question once with its first time, for its conversation alone', () => {
    markQuestionsDone('a', ['m1', 'm2'], 10);
    markQuestionsDone('a', ['m2'], 20);
    markQuestionsDone('nobody', ['m3'], 20);
    expect([...listDoneQuestions('a')].sort()).toEqual([['m1', 10], ['m2', 10]]);
    expect(listDoneQuestions('b').size).toBe(0);
    expect(stored()).toBe(2);
  });

  it('is kept by Mark as read, and by a restart', () => {
    markQuestionsDone('a', ['m1'], 10);
    markAnswersSeen('a', 'all', 1_000);
    closeOverdeckDatabase();
    expect([...listDoneQuestions('a').keys()]).toEqual(['m1']);
  });

  it('is added to a database that an older version made', () => {
    getOverdeckDatabase().exec('DROP TABLE conversation_done_questions');
    closeOverdeckDatabase();
    markQuestionsDone('a', ['m1'], 10);
    expect(stored()).toBe(1);
  });

  it('goes away with its conversation', () => {
    markQuestionsDone('a', ['m1'], 10);
    getOverdeckDatabase().prepare("DELETE FROM conversations WHERE name = 'a'").run();
    expect(stored()).toBe(0);
  });
});
