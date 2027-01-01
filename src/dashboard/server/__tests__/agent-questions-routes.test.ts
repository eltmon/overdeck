/**
 * PAN-7201: the question routes through the real request gate and token registry. A conversation's
 * own token really passes the gate for an answer (it holds `approve`), and is refused all the same.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { wake } = vi.hoisted(() => ({ wake: vi.fn() }));
vi.mock('../services/needs-you-state.js', () => ({ wakeNeedsYouWatch: wake }));
vi.mock('../../../lib/overdeck/conversations.js', async (original) => ({
  ...(await original<typeof import('../../../lib/overdeck/conversations.js')>()),
  getConversationByName: (name: string) => (name === 'conv-flywheel' ? { name, cwd: '/w', tmuxSession: name, issueId: null } : null),
}));

const oldHome = process.env.OVERDECK_HOME;
const home = mkdtempSync(join(tmpdir(), 'pan-7201-routes-'));
process.env.OVERDECK_HOME = home;

// A running dashboard always has this token; without it every write answers 503.
const { ensureInternalToken, INTERNAL_TOKEN_HEADER } = await import('../../../lib/internal-token.js');
const internalToken = ensureInternalToken();
const { _settleAccessTokenWritesForTests, createAccessToken } = await import('../../../lib/access-tokens.js');
const { AGENT_TOKEN_SCOPES } = await import('../../../lib/mcp/agent-token.js');
const { closeOverdeckDatabase } = await import('../../../lib/overdeck/infra.js');
const { remoteRequestGateLayer } = await import('../remote-request-gate.js');
const { makeAgentQuestionsRouteLayer } = await import('../routes/agent-questions.js');
const { makeAgentQuestionService } = await import('../services/agent-questions.js');

const deliver = vi.fn(async () => ({ ok: true as const, receipt: null }));
let ids = 0;
const app = Layer.mergeAll(remoteRequestGateLayer, makeAgentQuestionsRouteLayer(makeAgentQuestionService({
  now: Date.now,
  newId: () => `q-0000000${++ids}`,
  isAgent: () => false,
  asker: async () => ({ issueId: null, label: 'Flywheel', ended: false }),
  deliver,
  landed: async () => false,
  routes: { forList: () => async () => ({ wakes: false, issueId: null, flywheel: false }), send: async () => null },
})));

async function send(method: 'GET' | 'POST', path: string, token: string | { internal: string }, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://dashboard.test${path}`, {
    method,
    headers: { ...(typeof token === 'string' ? { authorization: `Bearer ${token}` } : { [INTERNAL_TOKEN_HEADER]: token.internal }), 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })).modify({ remoteAddress: Option.some('192.0.2.45') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  ))) as unknown as { status: number; body: { body?: Uint8Array } };
  return { status: response.status, json: JSON.parse(new TextDecoder().decode(response.body.body)) as Record<string, unknown> };
}

const QUESTION = { title: 'Ship tonight?', context: 'All checks are green.', choices: [{ label: 'Ship', effect: 'It goes out.' }, { label: 'Wait', effect: 'It waits.' }] };
const conversationToken = async (): Promise<string> => (await createAccessToken({
  name: 'flywheel', kind: 'token', scopes: [...AGENT_TOKEN_SCOPES.conversation], agentId: 'conv-flywheel', agentKind: 'conversation', role: 'conversation',
})).token;

beforeEach(() => { wake.mockClear(); deliver.mockClear(); });

afterAll(async () => {
  await _settleAccessTokenWritesForTests();
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

describe('question routes through the gate', () => {
  it('lets a conversation ask, list and close, but neither answer nor dismiss its own question', async () => {
    const token = await conversationToken();
    const asked = await send('POST', '/api/questions', token, QUESTION);
    expect(asked.status).toBe(201);
    const path = `/api/questions/${String(asked.json.id)}`;
    for (const action of ['answer', 'dismiss']) {
      expect(await send('POST', `${path}/${action}`, token, { answer: 'Ship' }), action).toMatchObject({ status: 403, json: { code: 'operator-only' } });
    }
    expect(deliver).not.toHaveBeenCalled();
    expect((await send('GET', '/api/questions', token)).json.questions).toHaveLength(1);
    expect((await send('POST', `${path}/resolve`, token, {})).json).toMatchObject({ status: 'resolved' });
  });

  it('lets the CLI ask with the machine token, and refuses that token as an answer', async () => {
    const cli = { internal: internalToken };
    const asked = await send('POST', '/api/questions', cli, { ...QUESTION, title: 'From the CLI?', from: 'conv-flywheel' });
    expect(asked.status).toBe(201);
    expect(await send('POST', `/api/questions/${String(asked.json.id)}/answer`, cli, { answer: 'Ship' })).toMatchObject({ status: 403, json: { code: 'operator-only' } });
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each([
    ['title', { title: 'Look at http://localhost:3000?' }],
    ['context', { context: 'Sign in at https://overdeck.example.ts.net/m/browser?tab=x first.' }],
    ['a choice', { choices: [{ label: 'http://localhost:3000', effect: 'It goes out.' }, QUESTION.choices[1]] }],
    ['a choice', { choices: [{ label: 'Ship', effect: 'Opens http://localhost:3000' }, QUESTION.choices[1]] }],
    ['link', { link: 'http://localhost:3000' }],
  ])('refuses a link to localhost in %s and names the right way', async (field, change) => {
    const refused = await send('POST', '/api/questions', await conversationToken(), { ...QUESTION, title: 'Local link?', ...change });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(new RegExp(`^${field} has a link to localhost\\..* as url to request_sign_in or request_secret;`));
  });

  it.each([
    'Postgres listens on localhost:5432.',
    'Open https://a.com/o?redirect_uri=http://localhost:80/cb',
    'See https://feature-pan-7838.overdeck.localhost/',
  ])('accepts the context %j', async (context) => {
    expect((await send('POST', '/api/questions', await conversationToken(), { ...QUESTION, title: `Fine? ${context.slice(0, 20)}`, context })).status).toBe(201);
  });

  it('stops a token without approve at the gate', async () => {
    const { token } = await createAccessToken({ name: 'reader', kind: 'token', scopes: ['read:conversations', 'tell'] });
    expect(await send('POST', '/api/questions/q-1/answer', token, { answer: 'Ship' })).toMatchObject({ status: 403, json: { error: 'insufficient_scope' } });
  });

  it('wakes the shared Needs-you read after a write, not after a read', async () => {
    const token = await conversationToken();
    await send('GET', '/api/questions', token);
    expect(wake).not.toHaveBeenCalled();
    await send('POST', '/api/questions', token, { ...QUESTION, title: 'Another one?' });
    expect(wake.mock.calls).toEqual([['questions']]);
  });
});
