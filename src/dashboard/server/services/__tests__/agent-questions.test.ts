/** PAN-7201: questions an agent asks without stopping, against a real database and a fake delivery. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../../routes/dashboard-auth.js';
// Loaded here, not in a test: the server modules behind it can take longer than one test's limit.
import { answerLanded, type AskerFacts, makeAgentQuestionService, type QuestionDelivery } from '../agent-questions.js';
import { claimAgentQuestion } from '../../../../lib/overdeck/agent-question-records.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';

vi.mock('../../../../lib/overdeck/conversations.js', async (original) => ({
  ...(await original<typeof import('../../../../lib/overdeck/conversations.js')>()),
  getConversationByName: (name: string) => (['flywheel', 'other', 'agent-pan-1'].includes(name) ? { name, cwd: '/w', tmuxSession: `conv-${name}`, issueId: null } : null),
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
let landed: boolean;
let now: number;
let lookups: number;

beforeEach(() => {
  oldHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'pan-7201-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  facts = { issueId: 'PAN-1', label: 'Flywheel', ended: false };
  delivery = async () => ({ ok: true, receipt: RECEIPT });
  sent = [];
  landed = false;
  now = T0;
  lookups = 0;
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
    asker: async () => { lookups += 1; return facts; },
    deliver: async (_asker, message) => { sent.push(message); return delivery(); },
    landed: async () => landed,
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

  it('shows an ended conversation as such, sends it nothing, and lets the operator dismiss it', async () => {
    const s = await service();
    await s.ask(FLYWHEEL, QUESTION);
    facts = { issueId: null, label: 'Flywheel', ended: true };
    expect(((await s.list(ROOT)).body as unknown as Listed).questions).toMatchObject([{ askerEnded: true, status: 'open' }]);
    expect((await s.answer(ROOT, 'q-00000001', { answer: 'Wait' })).body.code).toBe('asker-ended');
    expect(sent).toEqual([]);
    expect(s.dismiss(ROOT, 'q-00000001')).toMatchObject({ status: 200, body: { status: 'dismissed' } });
    expect(((await s.list(ROOT)).body as unknown as Listed).questions).toEqual([]);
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
