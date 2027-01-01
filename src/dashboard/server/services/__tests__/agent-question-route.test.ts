/** PAN-8361: where the answer to a question of an ended asker goes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { answerComment, type AnswerRouteDeps, type EndedAnswer, makeAnswerRoutes } from '../agent-question-route.js';

const CREDENTIAL: DashboardCredential = { kind: 'root-session' };
const QUESTION = {
  id: 'q-0000000a', askerKind: 'agent' as const, askerId: 'agent-pan-9', issueId: 'pan-9', title: 'Which region?', context: 'for the operator only',
  choices: [{ label: 'EU', effect: 'It runs in Frankfurt.' }, { label: 'US', effect: 'It runs in Ohio.' }], createdAtMs: Date.parse('2026-12-30T12:00:00.000Z'),
};
const CONVERSATION = { ...QUESTION, askerKind: 'conversation' as const, askerId: 'chat' };
const STATE = { id: 'agent-pan-9', issueId: 'PAN-9', workspace: '/w/feature-pan-9', status: 'stopped' };

function setup(overrides: Partial<AnswerRouteDeps> = {}) {
  const deps = {
    agentState: vi.fn(() => STATE),
    folderExists: vi.fn(async () => true),
    issueState: vi.fn(async () => ({ state: 'working' })),
    conversation: vi.fn(() => ({ archivedAt: null })),
    hasProject: vi.fn((id: string) => id.startsWith('PAN-')),
    commentRefusal: vi.fn(() => null),
    flywheelRuns: vi.fn(async () => true),
    wakeAgent: vi.fn(async () => null),
    wakeConversation: vi.fn(async () => null),
    comment: vi.fn(async () => ({ ok: true })),
    tellFlywheel: vi.fn(async () => null),
    ...overrides,
  };
  return { deps, routes: makeAnswerRoutes(deps as unknown as AnswerRouteDeps) };
}
const routeWith = (overrides: Partial<AnswerRouteDeps>, question: typeof QUESTION | typeof CONVERSATION = QUESTION) => setup(overrides).routes.forList()(question);
const as = <K extends keyof AnswerRouteDeps>(name: K, value: unknown) => ({ [name]: value }) as unknown as Partial<AnswerRouteDeps>;

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('who can be woken (D-2)', () => {
  it('wakes an agent that has its state, its workspace and an open issue', async () => {
    expect(await routeWith({})).toEqual({ wakes: true, issueId: 'PAN-9', flywheel: true });
  });

  it.each<[string, Partial<AnswerRouteDeps>]>([
    ['has no state any more', as('agentState', () => null)],
    ['is paused', as('agentState', () => ({ ...STATE, paused: true }))],
    ['was stopped by the operator', as('agentState', () => ({ ...STATE, stoppedByUser: true }))],
    ['has no workspace any more', as('folderExists', async () => false)],
    ['worked on a merged issue', as('issueState', async () => ({ state: 'merged' }))],
    ['worked on a closed issue', as('issueState', async () => ({ state: 'closed' }))],
    ['worked on an issue whose state is unknown', as('issueState', async () => null)],
    ['worked on an issue that no tracker answered for', as('issueState', async () => ({ state: 'working', trackerUnknown: true }))],
    ['worked on an issue whose pull requests are unknown', as('issueState', async () => ({ state: 'working', prUnknown: true }))],
    ['cannot be looked up', as('issueState', async () => { throw new Error('no service'); })],
  ])('does not wake an agent that %s', async (_name, facts) => {
    expect(await routeWith(facts)).toEqual({ wakes: false, issueId: 'PAN-9', flywheel: true });
  });

  it('wakes a conversation that exists and is not archived', async () => {
    expect((await routeWith({}, CONVERSATION)).wakes).toBe(true);
    expect((await routeWith(as('conversation', () => ({ archivedAt: '2026-12-31T00:00:00.000Z' })), CONVERSATION)).wakes).toBe(false);
    expect((await routeWith(as('conversation', () => null), CONVERSATION)).wakes).toBe(false);
  });

  it.each(['conv-flywheel', 'conv-flywheel~1'])('never wakes the Flywheel (%s)', async (askerId) => {
    expect((await routeWith({}, { ...CONVERSATION, askerId })).wakes).toBe(false);
  });
});

describe('the other places (D-3, D-4, D-7)', () => {
  it('names the first issue that a project here has, the same as the card', async () => {
    const question = { ...QUESTION, issueId: null as unknown as string, title: 'Drop UTF-8 for PAN-12 and PAN-13?' };
    expect((await routeWith({}, question)).issueId).toBe('PAN-12');
    expect((await routeWith({}, { ...question, title: 'Which one?' })).issueId).toBeNull();
  });

  it('names no issue that Overdeck may not comment on', async () => {
    expect(await routeWith(as('commentRefusal', () => 'gathered'))).toEqual({ wakes: true, issueId: null, flywheel: true });
  });

  it('asks once per list whether the Flywheel runs', async () => {
    const { deps, routes } = setup();
    const routeOf = routes.forList();
    await Promise.all([routeOf(QUESTION), routeOf(CONVERSATION)]);
    expect(deps.flywheelRuns).toHaveBeenCalledTimes(1);
  });

  it('has no place for the words of a managed bot', async () => {
    expect(await routeWith({}, { ...CONVERSATION, askerId: 'mbot-1' })).toEqual({ wakes: false, issueId: null, flywheel: false });
  });
});

describe('sending', () => {
  const answer = (overrides: Partial<EndedAnswer> = {}): EndedAnswer => ({
    question: QUESTION, label: 'agent-pan-9', answer: 'EU', message: 'Operator answered your question', answeredAtMs: 5, mayComment: true, credential: CREDENTIAL, ...overrides,
  });
  const ALL = { wakes: true, issueId: 'PAN-9', flywheel: true };

  it('wakes the agent and tells nobody else', async () => {
    const { deps, routes } = setup();
    expect(await routes.send(answer(), ALL)).toBeNull();
    expect(deps.wakeAgent).toHaveBeenCalledWith('agent-pan-9', 'Operator answered your question', 'agent-question:q-0000000a:5');
    expect(deps.comment).not.toHaveBeenCalled();
    expect(deps.tellFlywheel).not.toHaveBeenCalled();
  });

  it('wakes a conversation as the person who answered', async () => {
    const { deps, routes } = setup();
    expect(await routes.send(answer({ question: CONVERSATION }), ALL)).toBeNull();
    expect(deps.wakeConversation).toHaveBeenCalledWith('chat', 'Operator answered your question', CREDENTIAL);
  });

  it.each([
    ['fails', async () => 'only mail was queued'],
    ['throws', async () => { throw new Error('Failed to auto-resume agent'); }],
  ])('comments on the issue and tells the Flywheel when the wake %s', async (_name, wakeAgent) => {
    const { deps, routes } = setup({ wakeAgent });
    expect(await routes.send(answer(), ALL)).toBeNull();
    expect(deps.comment).toHaveBeenCalledTimes(1);
    expect(deps.comment).toHaveBeenCalledWith('PAN-9', answerComment(answer()));
    expect(deps.tellFlywheel).toHaveBeenCalledWith('Operator answered your question\n\nAsked by agent-pan-9, which has ended. The answer is a comment on PAN-9.');
  });

  it('writes the question, the answer, its effect and the asker into the comment, never the background', () => {
    const text = answerComment(answer());
    expect(text).toBe([
      '**The operator answered a question about this issue**', '', '**Question:** Which region?', '**Answer:** EU (It runs in Frankfurt.)', '',
      'Asked by agent-pan-9 on 2026-12-30. It had ended when the answer came, so the answer is here.',
    ].join('\n'));
    expect(answerComment(answer({ answer: 'Neither' }))).toContain('**Answer:** Neither\n');
    expect(text).not.toContain('for the operator only');
  });

  it('counts the comment also when the Flywheel does not take its message', async () => {
    const { routes } = setup({ tellFlywheel: async () => 'refused' });
    expect(await routes.send(answer(), { ...ALL, wakes: false })).toBeNull();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('refused'));
  });

  it('does not tell a Flywheel that does not run', async () => {
    const { deps, routes } = setup();
    expect(await routes.send(answer(), { wakes: false, issueId: 'PAN-9', flywheel: false })).toBeNull();
    expect(deps.tellFlywheel).not.toHaveBeenCalled();
  });

  it('gives the reason and tells nobody when the comment failed and can be tried again', async () => {
    const { deps, routes } = setup(as('comment', async () => ({ ok: false, uncertain: false, error: 'Bad credentials' })));
    expect(await routes.send(answer(), { ...ALL, wakes: false })).toBe('Not sent: no comment on PAN-9 (Bad credentials).');
    expect(deps.tellFlywheel).not.toHaveBeenCalled();
  });

  it('says that the comment may be there when the tracker gave no clear answer', async () => {
    const { deps, routes } = setup(as('comment', async () => ({ ok: false, uncertain: true, error: 'timed out' })));
    expect(await routes.send(answer(), { ...ALL, wakes: false })).toBe('The tracker gave no clear answer (timed out), so the comment may be there; look at PAN-9 first.');
    expect(deps.tellFlywheel).not.toHaveBeenCalled();
  });

  it('tells the Flywheel alone when no issue can take a comment', async () => {
    const { deps, routes } = setup();
    expect(await routes.send(answer(), { wakes: false, issueId: null, flywheel: true })).toBeNull();
    expect(deps.comment).not.toHaveBeenCalled();
    expect(deps.tellFlywheel).toHaveBeenCalledWith('Operator answered your question\n\nAsked by agent-pan-9, which has ended.');
  });

  it('tells the Flywheel alone when a rule turns out to forbid the comment', async () => {
    const { deps, routes } = setup(as('comment', async () => ({ ok: false, uncertain: false, refused: true, error: '#9 is a pull request' })));
    expect(await routes.send(answer(), { ...ALL, wakes: false })).toBeNull();
    expect(deps.tellFlywheel).toHaveBeenCalledTimes(1);
  });

  it('gives every reason when no place took the answer', async () => {
    const { routes } = setup({ wakeAgent: async () => 'agent is paused', tellFlywheel: async () => 'refused' });
    expect(await routes.send(answer(), { ...ALL, issueId: null })).toBe('Not sent: agent-pan-9 could not be woken (agent is paused); the Flywheel did not take it (refused).');
  });

  it('writes no comment that the person was not told about', async () => {
    const { deps, routes } = setup({ wakeAgent: async () => 'agent is paused' });
    expect(await routes.send(answer({ mayComment: false }), ALL)).toMatch(/^Not sent: agent-pan-9 could not be woken \(agent is paused\)\. Your answer would become a comment on PAN-9/);
    expect(deps.comment).not.toHaveBeenCalled();
  });
});
