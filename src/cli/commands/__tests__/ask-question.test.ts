/** PAN-7201: the forms of `pan ask` that do not stop the agent. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../exit.js', () => ({ exitCli: vi.fn(async () => {}) }));

import type { OperatorDecision } from '../../../lib/cloister/operator-decision.js';
import { exitCli } from '../../exit.js';
import { askCommand } from '../ask.js';
import { isQuestionForm, questionBody, runQuestionCommand } from '../ask-question.js';

const OPTIONS = { title: 'Ship tonight?', context: 'All checks are green.', option: ['Ship :: The release goes out.', 'Wait :: It goes out on Monday.'], recommend: '2' };

function deps(status: number, body: unknown) {
  const call = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  const log = vi.fn();
  const error = vi.fn();
  const openDecisions = vi.fn(async (): Promise<OperatorDecision[]> => []);
  return { call, log, error, openDecisions, env: { OVERDECK_AGENT_ID: 'conv-flywheel' } };
}

describe('isQuestionForm', () => {
  it.each([
    [['ask', '--title', 'x'], true],
    [['ask', '--title=x'], true],
    [['ask', 'list'], true],
    [['ask', 'resolve', 'q-1'], true],
    [['ask', 'PAN-1', 'Which one?', '--option', 'a'], false],
    [['ask', 'PAN-1', '--', '--title'], false],
    [['tell', 'x', '--title'], false],
  ])('%j → %s', (argv, expected) => {
    expect(isQuestionForm(argv)).toBe(expected);
  });
});

describe('askCommand', () => {
  it('refuses a flag of the other form instead of ignoring it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await askCommand('PAN-1', 'Which one?', { option: ['a', 'b'], careful: true, link: 'https://x.dev' });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('--careful, --link needs --title'));
    expect(exitCli).toHaveBeenCalledWith(1);
  });
});

describe('questionBody', () => {
  it('splits each choice into its label and what happens', () => {
    expect(questionBody({ ...OPTIONS, careful: true, freeAnswer: false })).toEqual({
      title: 'Ship tonight?',
      context: 'All checks are green.',
      choices: [{ label: 'Ship', effect: 'The release goes out.' }, { label: 'Wait', effect: 'It goes out on Monday.' }],
      recommended: 1,
      careful: true,
      allowFreeAnswer: false,
    });
  });

  it.each([
    [{ option: ['Ship :: Now.'] }, '2 to 4 choices'],
    [{ option: ['Ship', 'Wait :: Later.'] }, 'what happens when "Ship"'],
    [{ recommend: '3' }, '1 to 2'],
    [{ recommend: '0' }, '1 to 2'],
    [{ context: '' }, '--context'],
  ])('refuses %j', (change, text) => {
    expect(questionBody({ ...OPTIONS, ...change })).toContain(text);
  });
});

describe('runQuestionCommand', () => {
  it('asks for the conversation it runs in and prints the id', async () => {
    const d = deps(201, { id: 'q-1a2b3c4d' });
    expect(await runQuestionCommand('ask', undefined, OPTIONS, d)).toBe(0);
    expect(d.call).toHaveBeenCalledWith('/api/questions', { method: 'POST', body: expect.objectContaining({ from: 'conv-flywheel', recommended: 1 }) });
    expect(d.log.mock.calls[0]?.[0]).toContain('q-1a2b3c4d');
  });

  it('resolves by id, and passes on a refusal', async () => {
    const ok = deps(200, {});
    expect(await runQuestionCommand('resolve', 'q-1', {}, ok)).toBe(0);
    expect(ok.call).toHaveBeenCalledWith('/api/questions/q-1/resolve', { method: 'POST', body: { from: 'conv-flywheel' } });
    const refused = deps(404, { error: 'There is no such question.' });
    expect(await runQuestionCommand('resolve', 'q-1', {}, refused)).toBe(1);
    expect(refused.error).toHaveBeenCalledWith('There is no such question.');
  });

  it('lists only its own questions', async () => {
    const d = deps(200, { questions: [
      { id: 'q-1', askerId: 'flywheel', title: 'Mine?', status: 'open', answer: null },
      { id: 'q-2', askerId: 'other', title: 'Not mine?', status: 'open', answer: null },
    ] });
    expect(await runQuestionCommand('list', undefined, {}, d)).toBe(0);
    expect(d.log.mock.calls.flat()).toEqual(['q-1  open  Mine?']);
  });

  const blocking: OperatorDecision = {
    questionId: 'od-1a2b3c4d',
    issueId: 'PAN-1148',
    agentId: 'agent-pan-1148',
    question: 'Keep the old\nendpoint?',
    options: ['Keep', 'Drop'],
    askedAt: '2026-12-27T00:00:00Z',
  };
  const line = 'od-1a2b3c4d  open  Keep the old endpoint?  (PAN-1148 waits for the answer; pan ask PAN-1148 --withdraw takes it back)';

  it('lists an open blocking question after the others', async () => {
    const d = deps(200, { questions: [{ id: 'q-1', askerId: 'flywheel', title: 'Mine?', status: 'open', answer: null }] });
    d.openDecisions.mockResolvedValue([blocking]);
    expect(await runQuestionCommand('list', undefined, {}, d)).toBe(0);
    expect(d.openDecisions).toHaveBeenCalledWith('conv-flywheel');
    expect(d.log.mock.calls.flat()).toEqual(['q-1  open  Mine?', line]);
  });

  it('says that nothing is open only when both lists are empty', async () => {
    const none = deps(200, { questions: [] });
    await runQuestionCommand('list', undefined, {}, none);
    expect(none.log.mock.calls.flat()).toEqual(['No open questions.']);

    const onlyBlocking = deps(200, { questions: [] });
    onlyBlocking.openDecisions.mockResolvedValue([blocking]);
    await runQuestionCommand('list', undefined, {}, onlyBlocking);
    expect(onlyBlocking.log.mock.calls.flat()).toEqual([line]);
  });
});
