/**
 * PAN-6147 WI-3: the machine-side Linear agent API against a fake fetch and a fake `withToken` that
 * calls through with a known token and counts its calls. Timeouts run under fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type IntegrationAccessToken, ProviderUnauthorizedError } from '../integration-tokens.js';
import { createLinearAgentApi, LINEAR_CALL_TIMEOUT_MS, LinearApiError } from '../linear-agent-api.js';
import { LINEAR_GRAPHQL_URL } from '../../../../lib/tracker/linear-client.js';
import { LINE_BREAK_ANSWERS } from './fixtures/line-break-answers.js';

const TOKEN_VALUE = 'lin_oauth_secret_token_value_0123456789';
const APP_USER = 'app-user-1';
const TOKEN: IntegrationAccessToken = { accessToken: TOKEN_VALUE, expiresAt: Number.MAX_SAFE_INTEGER, appUserId: APP_USER };

interface Sent {
  readonly url: string;
  readonly authorization: string | null;
  readonly body: { readonly query: string; readonly variables: Record<string, unknown> };
}

function harness() {
  const sent: Sent[] = [];
  const answers: Array<() => Promise<Response>> = [];
  let withTokenCalls = 0;
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    sent.push({ url: String(url), authorization: headers.get('authorization'), body: JSON.parse(String(init?.body)) });
    const next = answers.shift();
    if (next === undefined) throw new Error('no answer queued');
    if (init?.signal) {
      // A real fetch rejects when its signal aborts; mirror that for the hanging answer.
      return Promise.race([
        next(),
        new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
      ]);
    }
    return next();
  });
  const tokens = {
    async withToken<T>(provider: string, workspaceId: string, call: (token: IntegrationAccessToken) => Promise<T>): Promise<T> {
      withTokenCalls += 1;
      expect(provider).toBe('linear');
      expect(workspaceId).toBe('ws-1');
      return call(TOKEN);
    },
  };
  const api = createLinearAgentApi({ tokens, fetch: fetchFn as unknown as typeof fetch });
  return {
    api,
    sent,
    answer(status: number, body: unknown) {
      answers.push(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
    },
    hang() {
      answers.push(() => new Promise<Response>(() => {}));
    },
    withTokenCalls: () => withTokenCalls,
  };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a rejection');
}

describe('linear agent api (PAN-6147)', () => {
  let consoleLines: string[];

  beforeEach(() => {
    consoleLines = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleLines.push(args.map(String).join(' '));
      });
    }
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    expect(consoleLines.join('\n')).not.toContain(TOKEN_VALUE);
  });

  it('posts an elicitation with options as a select signal, with the bearer token', async () => {
    const h = harness();
    h.answer(200, { data: { agentActivityCreate: { success: true } } });
    await h.api.postActivity('ws-1', 'sess-1', {
      type: 'elicitation',
      body: 'Pick a project',
      options: [
        { label: 'Mind Your Now (myn)', value: 'myn' },
        { label: 'Overdeck (overdeck)', value: 'overdeck' },
      ],
    });
    expect(h.withTokenCalls()).toBe(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.url).toBe(LINEAR_GRAPHQL_URL);
    expect(h.sent[0]?.authorization).toBe(`Bearer ${TOKEN_VALUE}`);
    expect(h.sent[0]?.body.query).toContain('agentActivityCreate');
    expect(h.sent[0]?.body.variables).toEqual({
      input: {
        agentSessionId: 'sess-1',
        content: { type: 'elicitation', body: 'Pick a project' },
        signal: 'select',
        signalMetadata: {
          options: [
            { label: 'Mind Your Now (myn)', value: 'myn' },
            { label: 'Overdeck (overdeck)', value: 'overdeck' },
          ],
        },
      },
    });
  });

  it.each(LINE_BREAK_ANSWERS)('keeps the line breaks of $name in the body (PAN-8221)', async ({ answer, posted }) => {
    const h = harness();
    h.answer(200, { data: { agentActivityCreate: { success: true } } });
    await h.api.postActivity('ws-1', 'sess-1', { type: 'response', body: answer });
    expect(h.sent[0]?.body.variables).toEqual({ input: { agentSessionId: 'sess-1', content: { type: 'response', body: posted } } });
  });

  it('posts a thought with no signal', async () => {
    const h = harness();
    h.answer(200, { data: { agentActivityCreate: { success: true } } });
    await h.api.postActivity('ws-1', 'sess-1', { type: 'thought', body: 'Starting ENG-42 in Mind Your Now.' });
    expect(h.sent[0]?.body.variables).toEqual({
      input: { agentSessionId: 'sess-1', content: { type: 'thought', body: 'Starting ENG-42 in Mind Your Now.' } },
    });
  });

  it('maps 401, errors[], failures and the timeout to their error kinds without leaking the token', async () => {
    const h = harness();

    h.answer(401, { errors: [{ message: `bad token ${TOKEN_VALUE}` }] });
    const unauthorized = await rejection(h.api.postActivity('ws-1', 'sess-1', { type: 'thought', body: 'x' }));
    expect(unauthorized).toBeInstanceOf(ProviderUnauthorizedError);

    h.answer(200, { errors: [{ message: `Entity not found ${TOKEN_VALUE}` }] });
    const rejected = await rejection(h.api.issueDelegation('ws-1', 'ENG-42'));
    expect(rejected).toBeInstanceOf(LinearApiError);
    expect((rejected as LinearApiError).code).toBe('graphql');

    h.answer(200, { data: { agentActivityCreate: { success: false } } });
    const noSuccess = await rejection(h.api.postActivity('ws-1', 'sess-1', { type: 'thought', body: 'x' }));
    expect((noSuccess as LinearApiError).code).toBe('graphql');

    h.answer(503, `upstream ${TOKEN_VALUE}`);
    const down = await rejection(h.api.postActivity('ws-1', 'sess-1', { type: 'thought', body: 'x' }));
    expect((down as LinearApiError).code).toBe('unavailable');

    h.answer(200, 'not json');
    const malformed = await rejection(h.api.postActivity('ws-1', 'sess-1', { type: 'thought', body: 'x' }));
    expect((malformed as LinearApiError).code).toBe('unavailable');

    h.answer(200, { data: null });
    const noData = await rejection(h.api.postActivity('ws-1', 'sess-1', { type: 'thought', body: 'x' }));
    expect((noData as LinearApiError).code).toBe('unavailable');

    vi.useFakeTimers();
    h.hang();
    const pending = rejection(h.api.issueDelegation('ws-1', 'ENG-42'));
    await vi.advanceTimersByTimeAsync(LINEAR_CALL_TIMEOUT_MS - 1);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const timedOut = await pending;
    expect(timedOut).toBeInstanceOf(LinearApiError);
    expect((timedOut as LinearApiError).code).toBe('unavailable');

    for (const error of [unauthorized, rejected, noSuccess, down, malformed, noData, timedOut]) {
      expect(error.message).not.toContain(TOKEN_VALUE);
      expect(error.message).not.toContain('Entity not found');
    }
  });

  it('compares the issue delegate with the app user', async () => {
    const h = harness();
    h.answer(200, { data: { issue: { id: 'uuid-42', delegate: { id: APP_USER } } } });
    await expect(h.api.issueDelegation('ws-1', 'ENG-42')).resolves.toEqual({ issueUuid: 'uuid-42', delegatedToApp: true });
    expect(h.sent[0]?.body.variables).toEqual({ id: 'ENG-42' });
    expect(h.sent[0]?.body.query).toContain('delegate { id }');

    h.answer(200, { data: { issue: { id: 'uuid-42', delegate: { id: 'someone-else' } } } });
    await expect(h.api.issueDelegation('ws-1', 'ENG-42')).resolves.toEqual({ issueUuid: 'uuid-42', delegatedToApp: false });

    h.answer(200, { data: { issue: { id: 'uuid-42', delegate: null } } });
    await expect(h.api.issueDelegation('ws-1', 'ENG-42')).resolves.toEqual({ issueUuid: 'uuid-42', delegatedToApp: false });

    h.answer(200, { data: { issue: null } });
    await expect(h.api.issueDelegation('ws-1', 'ENG-42')).resolves.toBeNull();
  });

  it('reads repository suggestions and nulls a non-number confidence', async () => {
    const h = harness();
    h.answer(200, {
      data: {
        issueRepositorySuggestions: {
          suggestions: [
            { repositoryFullName: 'acme/web', hostname: 'gitlab.com', confidence: 0.9 },
            { repositoryFullName: 'acme/api', hostname: 'gitlab.com', confidence: 'high' },
            { hostname: 'gitlab.com' },
          ],
        },
      },
    });
    const suggestions = await h.api.suggestRepositories('ws-1', {
      issueUuid: 'uuid-42',
      sessionId: 'sess-1',
      candidates: [
        { hostname: 'gitlab.com', repositoryFullName: 'acme/web' },
        { hostname: 'gitlab.com', repositoryFullName: 'acme/api' },
      ],
    });
    expect(suggestions).toEqual([
      { repositoryFullName: 'acme/web', hostname: 'gitlab.com', confidence: 0.9 },
      { repositoryFullName: 'acme/api', hostname: 'gitlab.com', confidence: null },
    ]);
    expect(h.sent[0]?.body.variables).toEqual({
      issueId: 'uuid-42',
      agentSessionId: 'sess-1',
      candidates: [
        { hostname: 'gitlab.com', repositoryFullName: 'acme/web' },
        { hostname: 'gitlab.com', repositoryFullName: 'acme/api' },
      ],
    });
    expect(h.sent[0]?.body.query).toContain('[CandidateRepository!]!');
    expect(h.sent[0]?.body.query).not.toContain('CandidateRepositoryInput');
  });

  it('suggestRepositories keeps a suggestion whose hostname is null', async () => {
    const h = harness();
    h.answer(200, {
      data: {
        issueRepositorySuggestions: {
          suggestions: [
            { repositoryFullName: 'llc/app', hostname: null, confidence: 0.8 },
            { repositoryFullName: 'acme/unknown', hostname: null, confidence: 0.5 },
            { repositoryFullName: 'acme/missing', confidence: 0.4 },
          ],
        },
      },
    });
    const suggestions = await h.api.suggestRepositories('ws-1', {
      issueUuid: 'uuid-42',
      sessionId: 'sess-1',
      candidates: [{ hostname: 'git.example.com', repositoryFullName: 'llc/app' }],
    });
    expect(suggestions).toEqual([{ repositoryFullName: 'llc/app', hostname: 'git.example.com', confidence: 0.8 }]);
  });
});

describe('PAN-6148 session updates', () => {
  it('posts an ephemeral action as action content with ephemeral: true', async () => {
    const h = harness();
    h.answer(200, { data: { agentActivityCreate: { success: true } } });
    await h.api.postActivity('ws-1', 'sess-1', { type: 'action', action: 'Bash', parameter: 'Run tests', ephemeral: true });
    expect(h.sent[0]?.body.variables).toEqual({
      input: { agentSessionId: 'sess-1', content: { type: 'action', action: 'Bash', parameter: 'Run tests' }, ephemeral: true },
    });
  });

  it('sends an action result when present, and no ephemeral key on a plain thought', async () => {
    const h = harness();
    h.answer(200, { data: { agentActivityCreate: { success: true } } });
    h.answer(200, { data: { agentActivityCreate: { success: true } } });
    await h.api.postActivity('ws-1', 'sess-1', { type: 'action', action: 'Bash', parameter: 'Run tests', result: 'passed' });
    await h.api.postActivity('ws-1', 'sess-1', { type: 'thought', body: 'Working on it.' });
    expect(h.sent[0]?.body.variables).toEqual({
      input: { agentSessionId: 'sess-1', content: { type: 'action', action: 'Bash', parameter: 'Run tests', result: 'passed' } },
    });
    const thoughtInput = h.sent[1]?.body.variables['input'] as Record<string, unknown>;
    expect(thoughtInput).toEqual({ agentSessionId: 'sess-1', content: { type: 'thought', body: 'Working on it.' } });
    expect('ephemeral' in thoughtInput).toBe(false);
  });

  it('sends agentSessionUpdate with the session id and the whole plan', async () => {
    const h = harness();
    h.answer(200, { data: { agentSessionUpdate: { success: true } } });
    await h.api.updateSession('ws-1', 'sess-1', {
      plan: [
        { content: 'Write the client', status: 'completed' },
        { content: 'Write the mirror', status: 'inProgress' },
      ],
    });
    expect(h.sent[0]?.body.query).toContain('agentSessionUpdate');
    expect(h.sent[0]?.body.query).toContain('AgentSessionUpdateInput');
    expect(h.sent[0]?.body.variables).toEqual({
      id: 'sess-1',
      input: {
        plan: [
          { content: 'Write the client', status: 'completed' },
          { content: 'Write the mirror', status: 'inProgress' },
        ],
      },
    });
  });

  it('sends only addedExternalUrls when the update holds only a link', async () => {
    const h = harness();
    h.answer(200, { data: { agentSessionUpdate: { success: true } } });
    await h.api.updateSession('ws-1', 'sess-1', {
      addedExternalUrls: [{ label: 'Pull request', url: 'https://github.com/acme/web/pull/7' }],
    });
    expect(h.sent[0]?.body.variables).toEqual({
      id: 'sess-1',
      input: { addedExternalUrls: [{ label: 'Pull request', url: 'https://github.com/acme/web/pull/7' }] },
    });
  });

  it('rejects graphql when Linear reports no success, and unavailable on HTTP 503', async () => {
    const h = harness();
    h.answer(200, { data: { agentSessionUpdate: { success: false } } });
    const noSuccess = await rejection(h.api.updateSession('ws-1', 'sess-1', { plan: [] }));
    expect(noSuccess).toBeInstanceOf(LinearApiError);
    expect((noSuccess as LinearApiError).code).toBe('graphql');

    h.answer(503, 'Service Unavailable');
    const down = await rejection(h.api.updateSession('ws-1', 'sess-1', { plan: [] }));
    expect(down).toBeInstanceOf(LinearApiError);
    expect((down as LinearApiError).code).toBe('unavailable');
  });
});
