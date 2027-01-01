/** PAN-7201: questions an agent asks without stopping, against a real database and a fake delivery. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentQuestionRoute } from '@overdeck/contracts';

import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import type { EndedAnswer } from '../agent-question-route.js';
// Loaded here, not in a test: the server modules behind it can take longer than one test's limit.
import { answerLanded, type AskerFacts, makeAgentQuestionService, type QuestionDelivery, resumeStoppedConversation } from '../agent-questions.js';
import { claimAgentQuestion, getAgentQuestion, insertCodexQuestion } from '../../../../lib/overdeck/agent-question-records.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { operatorAnsweredBetween, resetOperatorAnswers } from '../../../../lib/push/operator-answers.js';
import { eventually } from '../../../../../tests/helpers/eventually.js';

vi.mock('../../../../lib/overdeck/conversations.js', async (original) => ({
  ...(await original<typeof import('../../../../lib/overdeck/conversations.js')>()),
  getConversationByName: (name: string) => (['flywheel', 'other', 'agent-pan-1', 'mbot-1'].includes(name) ? { name, cwd: '/w', tmuxSession: `conv-${name}`, issueId: null, status: 'active' } : null),
}));

const T0 = Date.parse('2026-12-24T08:00:00.000Z');
const ROOT: DashboardCredential = { kind: 'root-session' };
const PHONE: DashboardCredential = { kind: 'phone', tokenId: 't', clientId: 'c', phoneKey: 'k', scopes: ['approve'] };
/** A conversation's own token really holds `approve` (AGENT_TOKEN_SCOPES.conversation). */
const agentToken = (agentId: string): DashboardCredential => ({
  kind: 'token', tokenId: `tok-${agentId}`, scopes: ['read:conversations', 'tell', 'operate', 'approve'], agentId, agentKind: 'conversation', role: 'conversation',
});
const FLYWHEEL = agentToken('flywheel');
const QUESTION = {
  title: 'Merge #7185 before the release?',
  context: 'It is approved and green. The release is cut tonight.',
  choices: [{ label: 'Merge now', effect: 'It ships tonight.' }, { label: 'Wait', effect: 'It ships next week.' }],
  recommended: 0,
};
const RECEIPT = { workspace: '/w', sessionId: 's', fromByteOffset: 10 };

let home: string;
let oldHome: string | undefined;
let facts: AskerFacts | null;
let delivery: () => Promise<QuestionDelivery>;
let sent: string[];
let landed: boolean | Error;
let route: AgentQuestionRoute;
let routed: EndedAnswer[];
let routing: () => Promise<string | null>;
let now: number;
let lookups: number;
/** What the asker lookup waits for, or null. */
let lookupWait: () => Promise<void> | null;
/** What starting a stopped conversation again answers: null, or why it did not start. */
let resume: (name: string) => Promise<string | null>;
/** Resumes and deliveries, in their order. */
let steps: string[];

beforeEach(() => {
  oldHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'pan-7201-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  facts = { issueId: 'PAN-1', label: 'Flywheel', ended: false, archived: false };
  resume = async () => null;
  steps = [];
  resetOperatorAnswers();
  delivery = async () => ({ ok: true, receipt: RECEIPT });
  sent = [];
  landed = false;
  route = { wakes: false, issueId: 'PAN-1', flywheel: true };
  routed = [];
  routing = async () => null;
  now = T0;
  lookups = 0;
  lookupWait = () => null;
});

afterEach(() => {
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

async function service() {
  let n = 0;
  return makeAgentQuestionService({
    now: () => now,
    newId: () => `q-0000000${++n}`,
    isAgent: (id) => id === 'agent-pan-1',
    asker: async () => { lookups += 1; const found = facts; await lookupWait(); return found; },
    resume: async (name) => { steps.push(`resume ${name}`); return resume(name); },
    deliver: async (_asker, message) => { steps.push('deliver'); sent.push(message); return delivery(); },
    landed: async () => { if (landed instanceof Error) throw landed; return landed; },
    routes: { forList: () => async () => route, send: async (answer) => { routed.push(answer); return routing(); } },
  });
}

type Listed = { questions: Array<Record<string, unknown>>; endedIds: string[] };

describe('asking', () => {
  it('answers an id at once and lists the question with its choices', async () => {
    const s = await service();
    expect(await s.ask(FLYWHEEL, { ...QUESTION, careful: true })).toEqual({ status: 201, body: { id: 'q-00000001' } });
    const { questions } = (await s.list(ROOT)).body as unknown as Listed;
    expect(questions).toMatchObject([{ id: 'q-00000001', askerId: 'flywheel', askerEnded: false, issueId: 'PAN-1', careful: true, recommended: 0, choices: QUESTION.choices, status: 'open' }]);
  });

  it.each([
    ['one choice', { choices: QUESTION.choices.slice(0, 1) }],
    ['a choice that does not say what happens', { choices: [QUESTION.choices[0], { label: 'Wait' }] }],
    ['a recommendation that is no choice', { recommended: 2 }],
    ['a link that is not a web page', { link: 'javascript:alert(1)' }],
    ['no context', { context: ' ' }],
  ])('refuses %s', async (_name, change) => {
    expect((await (await service()).ask(FLYWHEEL, { ...QUESTION, ...change })).body.code).toBe('bad-question');
  });

  it('lets the CLI ask for the conversation it runs in, and nobody else ask at all', async () => {
    const s = await service();
    expect((await s.ask({ kind: 'internal-token' }, { ...QUESTION, from: 'conv-flywheel' })).status).toBe(201);
    expect((await s.ask({ kind: 'internal-token' }, QUESTION)).body.code).toBe('asker-required');
    expect((await s.ask(ROOT, QUESTION)).status).toBe(403);
  });

  it('gives a pipeline agent one identity, whether it asks with its token or through the CLI', async () => {
    const s = await service();
    await s.ask({ kind: 'internal-token' }, { ...QUESTION, from: 'agent-pan-1' });
    expect(((await s.list(ROOT)).body as unknown as Listed).questions).toMatchObject([{ askerKind: 'agent', askerId: 'agent-pan-1' }]);
  });

  it('looks an asker up once per list, however many questions it has', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    await s.ask(FLYWHEEL, { ...QUESTION, title: 'Another one?' });
    lookups = 0;
    expect(((await s.list(ROOT)).body as unknown as Listed).questions).toHaveLength(2);
    expect(lookups).toBe(1);
  });

  it('refuses the same open question twice', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    expect((await s.ask(FLYWHEEL, QUESTION)).body.code).toBe('already-asked');
  });

  it('shows an agent token only its own questions', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    expect(((await s.list(agentToken('other'))).body as unknown as Listed).questions).toEqual([]);
    expect(((await s.list(FLYWHEEL)).body as unknown as Listed).questions).toHaveLength(1);
  });
});

describe('answering', () => {
  it('sends the title and the choice, shows Sent, and closes once the transcript has it', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    expect(await s.answer(PHONE, 'q-00000001', { answer: 'Merge now' })).toEqual({ status: 200, body: { id: 'q-00000001', status: 'sent' } });
    expect(sent).toEqual(['Operator answered your question (q-00000001):\n\nQ: Merge #7185 before the release?\nA: Merge now\n(It ships tonight.)']);
    expect(((await s.list(ROOT)).body as unknown as Listed).questions).toMatchObject([{ status: 'sent', answer: 'Merge now' }]);
    landed = true;
    expect((await s.list(ROOT)).body).toEqual({ questions: [], endedIds: ['q-00000001'] });
  });

  it.each<[string, DashboardCredential]>([
    ['the asker itself', FLYWHEEL],
    ['another agent', agentToken('other')],
    ['the machine token every agent can read', { kind: 'internal-token' }],
    ['a bot', { kind: 'token', tokenId: 'b', scopes: ['approve'], oauthClientId: 'odc_1' }],
    ['an agent on a linked machine', { kind: 'machine', tokenId: 'm', environmentId: 'e', scopes: ['approve'], actor: { agentId: 'a' }, access: 'operate' } as unknown as DashboardCredential],
  ])('refuses %s, for an answer and for a dismissal', async (_name, credential) => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    expect(await s.answer(credential, 'q-00000001', { answer: 'Merge now' })).toMatchObject({ status: 403, body: { code: 'operator-only' } });
    expect(s.dismiss(credential, 'q-00000001')).toMatchObject({ status: 403 });
    expect(sent).toEqual([]);
  });

  it('counts only the first of two tabs, also while the first is still sending', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    const result = Promise.withResolvers<QuestionDelivery>();
    const started = Promise.withResolvers<void>();
    delivery = () => { started.resolve(); return result.promise; };
    const first = s.answer(ROOT, 'q-00000001', { answer: 'Merge now' });
    await started.promise;
    expect(await s.answer(ROOT, 'q-00000001', { answer: 'Wait' })).toMatchObject({ status: 409, body: { code: 'already-answered' } });
    result.resolve({ ok: true, receipt: RECEIPT });
    expect((await first).status).toBe(200);
    expect((await s.answer(ROOT, 'q-00000001', { answer: 'Wait' })).status).toBe(409);
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['refuses', async (): Promise<QuestionDelivery> => ({ ok: false, error: 'the terminal refused the message' })],
    ['throws', async (): Promise<QuestionDelivery> => { throw new Error('the terminal refused the message'); }],
  ])('keeps the card and says why when the delivery %s, and takes a second try', async (_name, fails) => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    delivery = fails;
    expect(await s.answer(ROOT, 'q-00000001', { answer: 'Wait' })).toMatchObject({ status: 502, body: { code: 'delivery-failed', error: 'the terminal refused the message' } });
    expect(((await s.list(ROOT)).body as unknown as Listed).questions).toMatchObject([{ status: 'open', answer: null, lastError: 'Not sent: the terminal refused the message' }]);
    delivery = async () => ({ ok: true, receipt: null });
    expect(await s.answer(ROOT, 'q-00000001', { answer: 'Wait' })).toMatchObject({ body: { status: 'received' } });
  });

  it('does not claim "Not sent" when the answer may have arrived', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    delivery = async () => ({ ok: false, error: 'Delivery could not be confirmed.', uncertain: true });
    expect((await s.answer(ROOT, 'q-00000001', { answer: 'Wait' })).body.reason).toBe('Delivery could not be confirmed.');
    expect(((await s.list(ROOT)).body as unknown as Listed).questions).toMatchObject([{ status: 'open', lastError: 'Delivery could not be confirmed.' }]);
  });

  it('takes a typed answer only when the question allows one', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, { ...QUESTION, allowFreeAnswer: false });
    await s.ask(FLYWHEEL, { ...QUESTION, title: 'Another one?' });
    expect((await s.answer(ROOT, 'q-00000001', { answer: 'Tomorrow' })).body.code).toBe('bad-answer');
    expect((await s.answer(ROOT, 'q-00000002', { answer: 'Tomorrow' })).status).toBe(200);
  });

  it('opens a question again whose delivery a restart cut off', async () => {
    await (await service()).ask(FLYWHEEL, QUESTION);
    claimAgentQuestion('q-00000001', 'Wait', T0);
    const restarted = await service();
    const status = async () => ((await restarted.list(ROOT)).body as unknown as Listed).questions[0];
    // During a reload the other dashboard may still be sending it.
    now = T0 + 60_000;
    expect(await status()).toMatchObject({ status: 'sending' });
    now = T0 + 4 * 60_000;
    expect(await status()).toMatchObject({ status: 'open', lastError: expect.stringContaining('restarted') });
  });
});

describe('closing without an answer', () => {
  it('lets the asker resolve its own question, and only its own', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    expect(s.resolve(agentToken('other'), 'q-00000001', {})).toMatchObject({ status: 404 });
    expect(s.resolve(FLYWHEEL, 'q-00000001', {})).toEqual({ status: 200, body: { id: 'q-00000001', status: 'resolved' } });
    expect((await s.answer(ROOT, 'q-00000001', { answer: 'Wait' })).body.code).toBe('already-answered');
    expect((await s.list(ROOT)).body).toEqual({ questions: [], endedIds: ['q-00000001'] });
  });

  it('lets the operator dismiss a question of an ended asker', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    facts = null;
    expect(s.dismiss(ROOT, 'q-00000001')).toMatchObject({ status: 200, body: { status: 'dismissed' } });
    expect(((await s.list(ROOT)).body as unknown as Listed).questions).toEqual([]);
  });
});

describe('a question from Codex\'s own tool (PAN-8359)', () => {
  const ID = 'q-0c0de001';
  const codex = (change: Partial<Parameters<typeof insertCodexQuestion>[0]> = {}) => insertCodexQuestion({
    id: ID, askerKind: 'conversation', askerId: 'flywheel', issueId: null, title: 'Which color?', options: ['Red', 'Blue'], recommended: 0, createdAtMs: T0, ...change,
  });
  const ended = (change: Partial<AskerFacts> = {}) => { facts = { issueId: null, label: 'Flywheel', ended: true, archived: false, ...change }; };
  const questions = async (s: Awaited<ReturnType<typeof service>>) => ((await s.list(ROOT)).body as unknown as Listed).questions;

  it('says where it came from, and that an answer starts an ended conversation again', async () => {
    const s = await service();
    codex();
    const [running] = await questions(s);
    expect(running).toMatchObject({ id: ID, source: 'codex', askerEnded: false, context: '', choices: [{ label: 'Red', effect: '' }, { label: 'Blue', effect: '' }] });
    expect(running).not.toHaveProperty('answerResumes');
    ended();
    expect(await questions(s)).toMatchObject([{ id: ID, source: 'codex', askerEnded: false, answerResumes: true }]);
  });

  it('has none of these fields for a question from pan ask', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    ended();
    const [question] = await questions(s);
    expect(question).toMatchObject({ askerEnded: true });
    expect(question).not.toHaveProperty('source');
    expect(question).not.toHaveProperty('answerResumes');
  });

  it('starts an ended conversation once, then sends the answer, and notes it for the push history', async () => {
    const s = await service();
    codex();
    ended();
    expect(await s.answer(ROOT, ID, { answer: 'Blue' })).toEqual({ status: 200, body: { id: ID, status: 'sent' } });
    expect(steps).toEqual(['resume flywheel', 'deliver']);
    expect(sent).toEqual([`Operator answered your question (${ID}):\n\nQ: Which color?\nA: Blue`]);
    expect(operatorAnsweredBetween(`auq:${ID}`, T0, T0, T0)).toBe(true);
  });

  it('opens again with the reason when the conversation does not start, and sends nothing', async () => {
    const s = await service();
    codex();
    ended();
    resume = async () => 'Codex is not signed in';
    expect(await s.answer(ROOT, ID, { answer: 'Blue' })).toMatchObject({ status: 502, body: { code: 'delivery-failed' } });
    expect(sent).toEqual([]);
    expect(await questions(s)).toMatchObject([{ status: 'open', answer: null, lastError: 'Not sent: the conversation did not start again: Codex is not signed in' }]);
    expect(operatorAnsweredBetween(`auq:${ID}`, T0, T0, T0)).toBe(false);
  });

  it('is not listed and not answered while its conversation is archived', async () => {
    const s = await service();
    codex();
    ended({ archived: true });
    expect(await questions(s)).toEqual([]);
    expect((await s.answer(ROOT, ID, { answer: 'Blue' })).body.code).toBe('asker-ended');
    expect(steps).toEqual([]);
    ended();
    expect(await questions(s)).toHaveLength(1);
  });

  it("sends the answer of an ended pipeline agent on by PAN-8361's way, and notes it for the push history", async () => {
    const s = await service();
    codex({ askerKind: 'agent', askerId: 'agent-pan-1' });
    ended();
    const [question] = await questions(s);
    expect(question).toMatchObject({ askerEnded: true, source: 'codex', answerRoute: route });
    expect(question).not.toHaveProperty('answerResumes');
    expect((await s.answer(ROOT, ID, { answer: 'Blue' })).body.code).toBe('comment-not-confirmed');
    expect(operatorAnsweredBetween(`auq:${ID}`, T0, T0, T0)).toBe(false);
    expect((await s.answer(ROOT, ID, { answer: 'Blue', commentOn: 'PAN-1' })).body.status).toBe('received');
    expect(routed).toHaveLength(1);
    expect(steps).toEqual([]);
    expect(operatorAnsweredBetween(`auq:${ID}`, T0, T0, T0)).toBe(true);
  });

  it.each(['conv-flywheel', 'mbot-1'])('does not start %s again for an answer', async (askerId) => {
    const s = await service();
    codex({ askerId });
    ended();
    const [question] = await questions(s);
    expect(question).toMatchObject({ askerEnded: true });
    expect(question).not.toHaveProperty('answerResumes');
    expect((await s.answer(ROOT, ID, { answer: 'Blue' })).status).toBe(409);
    expect(steps).toEqual([]);
  });

  it('never sends the answer of a conversation to another place, also when it ended before it read one', async () => {
    const s = await service();
    codex();
    await s.answer(ROOT, ID, { answer: 'Blue' });
    ended();
    const [question] = await questions(s);
    expect(question).toMatchObject({ status: 'open', answer: null, answerResumes: true, askerEnded: false });
    expect(question).not.toHaveProperty('answerRoute');
    expect((await s.answer(ROOT, ID, { answer: 'Blue' })).body.status).toBe('sent');
    expect(steps).toEqual(['resume flywheel', 'deliver', 'resume flywheel', 'deliver']);
    expect(routed).toEqual([]);
  });

  const second = () => codex({ id: 'q-0c0de002', title: 'And the size?', options: ['Small', 'Wait'], createdAtMs: T0 + 1 });

  it('two answers at the same time start the conversation once and arrive in their order', async () => {
    const s = await service();
    codex();
    second();
    ended();
    // The door as it is: it reads "not running", takes its time, and only then has a process.
    let running = false;
    let starts = 0;
    let open!: () => void;
    const starting = new Promise<void>((done) => { open = done; });
    resume = async () => {
      if (!running) { await starting; running = true; starts += 1; }
      return null;
    };

    const first = s.answer(ROOT, ID, { answer: 'Blue' });
    const next = s.answer(ROOT, 'q-0c0de002', { answer: 'Wait' });
    await eventually(async () => expect((await questions(s)).map((q) => q['status'])).toEqual(['sending', 'sending']));
    open();

    expect((await Promise.all([first, next])).map((result) => result.status)).toEqual([200, 200]);
    expect(starts).toBe(1);
    expect(sent.map((message) => /A: (\w+)/.exec(message)?.[1])).toEqual(['Blue', 'Wait']);
  });

  it('sends the next answer also when the first one does not start the conversation', async () => {
    const s = await service();
    codex();
    second();
    ended();
    let open!: () => void;
    const starting = new Promise<void>((done) => { open = done; });
    let calls = 0;
    resume = async () => {
      calls += 1;
      if (calls > 1) return null;
      await starting;
      return 'it has no free slot';
    };

    const first = s.answer(ROOT, ID, { answer: 'Blue' });
    const next = s.answer(ROOT, 'q-0c0de002', { answer: 'Wait' });
    await eventually(async () => expect((await questions(s)).map((q) => q['status'])).toEqual(['sending', 'sending']));
    expect(steps).toEqual(['resume flywheel']);
    open();

    expect((await Promise.all([first, next])).map((result) => result.status)).toEqual([502, 200]);
    expect(steps).toEqual(['resume flywheel', 'resume flywheel', 'deliver']);
  });

  it('asks the door for a conversation whose status says active, and the door looks at the process', async () => {
    const s = await service();
    codex();
    const order: string[] = [];
    resume = (name) => resumeStoppedConversation(name, {
      resume: async (asked) => { order.push(`start ${asked}`); return { status: 200, body: {} }; },
    });
    delivery = async () => { order.push('deliver'); return { ok: true, receipt: null }; };
    expect((await s.answer(ROOT, ID, { answer: 'Red' })).status).toBe(200);
    expect(order).toEqual(['start flywheel', 'deliver']);
  });

  it.each([
    ['the reason of the refusal', async () => ({ status: 409, body: { error: 'It is being restarted' } }), 'It is being restarted'],
    ['the status without a reason', async () => ({ status: 500, body: {} }), 'HTTP 500'],
    ['the error', async () => { throw new Error('no terminal'); }, 'no terminal'],
  ])('tells %s when the start fails', async (_name, start, reason) => {
    expect(await resumeStoppedConversation('flywheel', { resume: start })).toBe(reason);
  });
});

describe('a question whose asker has ended (PAN-8361)', () => {
  const ENDED: AskerFacts = { issueId: 'PAN-1', label: 'Release chat', ended: true, archived: false };
  const listed = async (s: Awaited<ReturnType<typeof service>>) => ((await s.list(ROOT)).body as unknown as Listed).questions;
  const asked = async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    expect((await listed(s))[0]).not.toHaveProperty('answerRoute');
    facts = ENDED;
    return s;
  };

  it('stays listed with the place its answer goes to, and closes once a place took the answer', async () => {
    const s = await asked();
    expect(await listed(s)).toMatchObject([{ askerEnded: true, status: 'open', answerRoute: route }]);
    expect(await s.answer(ROOT, 'q-00000001', { answer: 'Wait', commentOn: 'PAN-1' })).toEqual({ status: 200, body: { id: 'q-00000001', status: 'received' } });
    expect(routed).toMatchObject([{ label: 'Release chat', answer: 'Wait', answeredAtMs: T0, mayComment: true, message: expect.stringContaining('A: Wait\n(It ships next week.)') }]);
    // Never by the way of a live asker.
    expect(sent).toEqual([]);
    expect((await s.list(ROOT)).body).toEqual({ questions: [], endedIds: ['q-00000001'] });
  });

  it('stays listed also when nothing is left of the asker', async () => {
    const s = await asked();
    facts = null;
    expect(await listed(s)).toMatchObject([{ askerEnded: true, askerLabel: 'flywheel', answerRoute: route }]);
    expect((await s.answer(ROOT, 'q-00000001', { answer: 'Wait', commentOn: 'PAN-1' })).status).toBe(200);
  });

  it.each([
    ['says why', async () => 'Not sent: no comment on PAN-1 (Bad credentials).', 'Not sent: no comment on PAN-1 (Bad credentials).'],
    ['throws', async (): Promise<string | null> => { throw new Error('boom'); }, 'Not sent: boom'],
  ])('opens again with the reason when no place took the answer and the route %s', async (_name, fails, reason) => {
    const s = await asked();
    routing = fails;
    expect(await s.answer(ROOT, 'q-00000001', { answer: 'Wait', commentOn: 'PAN-1' })).toMatchObject({ status: 502, body: { code: 'delivery-failed', reason } });
    expect(await listed(s)).toMatchObject([{ status: 'open', answer: null, lastError: reason }]);
    routing = async () => null;
    expect((await s.answer(ROOT, 'q-00000001', { answer: 'Wait', commentOn: 'PAN-1' })).status).toBe(200);
  });

  it('takes the answers in the order in which they arrived, also when the first lookup ends last', async () => {
    let open!: () => void;
    const slow = new Promise<void>((done) => { open = done; });
    const s = await asked();
    await s.ask(FLYWHEEL, { ...QUESTION, title: 'And the second one?' });
    facts = null;
    const later = lookups;
    lookupWait = () => (lookups === later + 1 ? slow : null);

    const first = s.answer(ROOT, 'q-00000001', { answer: 'Merge now', commentOn: 'PAN-1' });
    const next = s.answer(ROOT, 'q-00000002', { answer: 'Wait', commentOn: 'PAN-1' });
    await eventually(() => expect(getAgentQuestion('q-00000002')?.status).toBe('sending'));
    expect(routed).toEqual([]);
    open();

    expect((await Promise.all([first, next])).map((result) => result.status)).toEqual([200, 200]);
    expect(routed.map((answer) => answer.answer)).toEqual(['Merge now', 'Wait']);
  });

  it('claims nothing when there is no place at all', async () => {
    const s = await asked();
    route = { wakes: false, issueId: null, flywheel: false };
    expect(await s.answer(ROOT, 'q-00000001', { answer: 'Wait' })).toMatchObject({ status: 409, body: { code: 'nobody-to-tell' } });
    expect(routed).toEqual([]);
    expect(await listed(s)).toMatchObject([{ status: 'open', answer: null }]);
  });

  it('writes no comment that the card did not announce', async () => {
    const s = await asked();
    for (const body of [{ answer: 'Wait' }, { answer: 'Wait', commentOn: 'PAN-2' }]) {
      expect(await s.answer(ROOT, 'q-00000001', body)).toMatchObject({ status: 409, body: { code: 'comment-not-confirmed', reason: expect.stringContaining('a comment on PAN-1, which others can read') } });
    }
    expect(routed).toEqual([]);
    expect(await listed(s)).toMatchObject([{ status: 'open' }]);
    // To wake the asker shows the answer to nobody else.
    route = { wakes: true, issueId: 'PAN-1', flywheel: true };
    expect((await s.answer(ROOT, 'q-00000001', { answer: 'Wait' })).status).toBe(200);
    expect(routed).toMatchObject([{ mayComment: false }]);
  });

  it('counts only the first of two answers', async () => {
    const s = await asked();
    const result = Promise.withResolvers<string | null>();
    const started = Promise.withResolvers<void>();
    routing = () => { started.resolve(); return result.promise; };
    const first = s.answer(ROOT, 'q-00000001', { answer: 'Wait', commentOn: 'PAN-1' });
    await started.promise;
    // A wake can take longer than a delivery that a restart cut off.
    now = T0 + 10 * 60_000;
    expect(await listed(s)).toMatchObject([{ status: 'sending' }]);
    expect((await s.answer(ROOT, 'q-00000001', { answer: 'Merge now', commentOn: 'PAN-1' })).body.code).toBe('already-answered');
    result.resolve(null);
    expect((await first).status).toBe(200);
    expect(routed).toHaveLength(1);
  });

  it("refuses the answer to a managed bot's conversation that no item takes", async () => {
    const s = await service();
    await s.ask(agentToken('mbot-1'), QUESTION);
    facts = ENDED;
    expect(await s.answer(ROOT, 'q-00000001', { answer: 'Wait', commentOn: 'PAN-1' })).toMatchObject({ status: 409, body: { code: 'asker-ended' } });
    expect(routed).toEqual([]);
  });

  it('opens a sent question again when the asker ended before it read the answer', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    await s.answer(ROOT, 'q-00000001', { answer: 'Merge now' });
    expect(await listed(s)).toMatchObject([{ status: 'sent' }]);
    facts = ENDED;
    // A transcript that cannot be read does not say that the answer was not read.
    landed = new Error('EIO');
    expect(await listed(s)).toMatchObject([{ status: 'sent', answer: 'Merge now' }]);
    landed = false;
    expect(await listed(s)).toMatchObject([{ status: 'open', answer: null, answerRoute: route, lastError: 'Release chat ended before it read your answer: Merge now. Answer again to send it on.' }]);
    expect(routed).toEqual([]);
    expect((await s.answer(ROOT, 'q-00000001', { answer: 'Merge now', commentOn: 'PAN-1' })).body.status).toBe('received');
  });

  it('closes a sent question that the asker read before it ended', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    await s.answer(ROOT, 'q-00000001', { answer: 'Merge now' });
    facts = ENDED;
    landed = true;
    expect(await listed(s)).toEqual([]);
  });
});

describe('answerLanded', () => {
  const asker = { kind: 'conversation', id: 'flywheel' } as const;
  const probe = (shownIn: string) => vi.fn(async (_workspace: string, sessionId: string) => ({ matchedUserRecord: sessionId === shownIn, realAssistantTurnCount: 0, compactBoundaryCount: 0 }));

  it('looks in the session the conversation moved to', async () => {
    const moved = probe('new');
    expect(await answerLanded(RECEIPT, 'm', asker, { probe: moved, currentSession: () => 'new' })).toBe(true);
    expect(moved).toHaveBeenLastCalledWith('/w', 'new', 0, 'm');
    expect(await answerLanded(RECEIPT, 'm', asker, { probe: probe('nowhere'), currentSession: () => 'new' })).toBe(false);
    const same = probe('nowhere');
    expect(await answerLanded(RECEIPT, 'm', asker, { probe: same, currentSession: () => 's' })).toBe(false);
    expect(same).toHaveBeenCalledTimes(1);
  });
});
