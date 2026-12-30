/**
 * PAN-6511 (D-5) — the in-memory question/plan answer draft store.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { useAnswerDrafts } from '../../../lib/needsYou/answerDrafts';

beforeEach(() => {
  useAnswerDrafts.setState({ questions: {}, plans: {} });
});

describe('useAnswerDrafts', () => {
  it('starts empty and round-trips a question draft', () => {
    expect(useAnswerDrafts.getState().questions['tu-1']).toBeUndefined();
    useAnswerDrafts.getState().setQuestion('tu-1', { chosen: [['Postgres']], customText: '' });
    expect(useAnswerDrafts.getState().questions['tu-1']).toEqual({ chosen: [['Postgres']], customText: '' });
  });

  it('round-trips a plan draft', () => {
    useAnswerDrafts.getState().setPlan('tu-2', 'Needs tests first');
    expect(useAnswerDrafts.getState().plans['tu-2']).toBe('Needs tests first');
  });

  it('clear removes both the question and plan entry for a toolUseId, leaving others', () => {
    useAnswerDrafts.getState().setQuestion('tu-1', { chosen: [['Postgres']], customText: '' });
    useAnswerDrafts.getState().setPlan('tu-1', 'feedback');
    useAnswerDrafts.getState().setQuestion('tu-2', { chosen: [['SQLite']], customText: '' });

    useAnswerDrafts.getState().clear('tu-1');

    expect(useAnswerDrafts.getState().questions['tu-1']).toBeUndefined();
    expect(useAnswerDrafts.getState().plans['tu-1']).toBeUndefined();
    expect(useAnswerDrafts.getState().questions['tu-2']).toEqual({ chosen: [['SQLite']], customText: '' });
  });
});
