/** PAN-7670 WI-4: what is stored of the answers that the operator has seen, and which answers are new. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANSWERS_BASELINE_SETTING } from '../conversation-questions-schema.js';
import { createConversation } from '../conversations.js';
import { answersBaseline, answersNewSince, listSeenAnswers, markAnswersSeen, newAnswerRule } from '../conversation-seen-answers.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../infra.js';

const HOUR = 3_600_000;
const BASELINE = Date.UTC(2026, 11, 27, 10);
const at = (ms: number) => new Date(ms).toISOString();
const setBaseline = (value: string) => getOverdeckDatabase().prepare('UPDATE app_settings SET value = ? WHERE key = ?').run(value, ANSWERS_BASELINE_SETTING);
const setCreated = (name: string, ms: number) => getOverdeckDatabase().prepare('UPDATE conversations SET created_at = ? WHERE name = ?').run(ms, name);
const isNew = (name: string, messageId: string, ms: number) => newAnswerRule(name)({ messageId, at: at(ms) });
const stored = () => getOverdeckDatabase().prepare('SELECT COUNT(*) AS n FROM conversation_seen_answers').get<{ n: number }>()?.n;

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7670-seen-'));
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
  for (const name of ['a', 'b']) {
    createConversation({ name, tmuxSession: `conv-${name}`, cwd: home });
    setCreated(name, BASELINE - 5 * HOUR);
  }
  setBaseline(String(BASELINE));
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('which answers are new', () => {
  it('has nothing new from before the first start with this version', () => {
    expect(answersBaseline()).toBe(BASELINE);
    expect(isNew('a', 'm1', BASELINE - 1)).toBe(false);
    expect(isNew('a', 'm1', BASELINE + 1)).toBe(true);
  });

  it('has nothing new from before the conversation was created, as in a fork', () => {
    setCreated('a', BASELINE + HOUR);
    expect(isNew('a', 'm1', BASELINE + 1)).toBe(false);
    expect(isNew('a', 'm1', BASELINE + HOUR + 1)).toBe(true);
  });

  it('has nothing new with a broken baseline, an answer without a time, or an unknown name', () => {
    expect(newAnswerRule('a')({ messageId: 'm1', at: '' })).toBe(false);
    expect(isNew('nobody', 'm1', BASELINE + 1)).toBe(false);
    setBaseline('broken');
    expect(answersBaseline()).toBeNull();
    expect(answersNewSince('a')).toBeNull();
    expect(isNew('a', 'm1', BASELINE + 1)).toBe(false);
  });
});

describe('markAnswersSeen', () => {
  it('stores each answer once, for its conversation alone', () => {
    markAnswersSeen('a', ['m1', 'm2'], BASELINE + 1);
    markAnswersSeen('a', ['m2'], BASELINE + 2);
    markAnswersSeen('nobody', ['m3'], BASELINE + 2);
    expect([...listSeenAnswers('a')].sort()).toEqual(['m1', 'm2']);
    expect(listSeenAnswers('b').size).toBe(0);
    expect(isNew('a', 'm1', BASELINE + 1)).toBe(false);
    expect(isNew('a', 'm3', BASELINE + 1)).toBe(true);
    expect(isNew('b', 'm1', BASELINE + 1)).toBe(true);
    expect(stored()).toBe(2);
  });

  it('with all, marks every answer until then in one row, and a later one stays new', () => {
    markAnswersSeen('a', ['m1', 'm2'], BASELINE + 1);
    markAnswersSeen('a', 'all', BASELINE + HOUR);
    markAnswersSeen('a', 'all', BASELINE + 2 * HOUR);
    expect(stored()).toBe(1);
    expect(listSeenAnswers('a').size).toBe(0);
    expect(isNew('a', 'm9', BASELINE + 2 * HOUR)).toBe(false);
    expect(isNew('a', 'm9', BASELINE + 2 * HOUR + 1)).toBe(true);
    expect(isNew('b', 'm9', BASELINE + 1)).toBe(true);
  });

  it('with an older all that arrives later, keeps what was seen after it', () => {
    markAnswersSeen('a', 'all', BASELINE + 3 * HOUR);
    markAnswersSeen('a', 'all', BASELINE + 2 * HOUR);
    expect(isNew('a', 'm9', BASELINE + 3 * HOUR)).toBe(false);
    markAnswersSeen('b', ['m1'], BASELINE + 3 * HOUR);
    markAnswersSeen('b', 'all', BASELINE + HOUR);
    expect(isNew('b', 'm1', BASELINE + 2 * HOUR)).toBe(false);
    expect(isNew('b', 'm2', BASELINE + 2 * HOUR)).toBe(true);
  });

  it('goes away with its conversation', () => {
    markAnswersSeen('a', ['m1'], BASELINE + 1);
    getOverdeckDatabase().prepare("DELETE FROM conversations WHERE name = 'a'").run();
    expect(stored()).toBe(0);
  });
});
