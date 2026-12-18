import { describe, expect, it } from 'vitest';
import {
  checkHealth,
  probeQueries,
  scanText,
  sessionTimeline,
  signWebhook,
  STALE_OFFSET_MS,
} from '../../../scripts/anywhere/linear-live-check-lib.mjs';

const CONNECT = 'https://connect.example.test';
const SECRET = 'whsec-test';
const NOW = 1_800_000_000_000;
const now = () => NOW;
const TOKEN_IN_BODY = 'lin_oauth_leakedtoken';

interface SentRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

type Answer = (req: SentRequest) => { status: number; body: unknown };

function fakeFetch(answer: Answer) {
  const sent: SentRequest[] = [];
  const fetch = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const req: SentRequest = { url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body };
    sent.push(req);
    const { status, body } = answer(req);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { fetch, sent };
}

/** Answers like the deployed Worker once its four Linear secrets are set. */
const configuredWorker: Answer = (req) => {
  if (req.url.endsWith('/healthz')) return { status: 200, body: { ok: true, configured: true, linear: true, note: TOKEN_IN_BODY } };
  if (req.url.endsWith('/i/linear/install')) return { status: 400, body: `<html>Install link expired ${TOKEN_IN_BODY}</html>` };
  const raw = req.body ?? '';
  const signature = req.headers['Linear-Signature'] ?? '';
  if (signature !== signWebhook(SECRET, raw)) return { status: 401, body: { error: 'bad_signature' } };
  const { webhookTimestamp } = JSON.parse(raw) as { webhookTimestamp: number };
  if (Math.abs(NOW - webhookTimestamp) > 60_000) return { status: 401, body: { error: 'stale' } };
  return { status: 200, body: { ok: true } };
};

/** The control: a Worker without the Linear secrets. */
const unconfiguredWorker: Answer = () => ({ status: 503, body: { error: 'linear_not_configured' } });

describe('linear live check: health', () => {
  it('linearLive applies the configured behavior', async () => {
    const configured = fakeFetch(configuredWorker);
    const result = await checkHealth({ connect: CONNECT, fetch: configured.fetch, now, webhookSecret: SECRET });
    expect(result.ok).toBe(true);
    expect(result.steps.map((s) => [s.name, s.ok])).toEqual([
      ['healthz', true],
      ['install-unconfigured', true],
      ['webhook-bad-signature', true],
      ['webhook-stale', true],
    ]);

    const control = fakeFetch(unconfiguredWorker);
    const refused = await checkHealth({ connect: CONNECT, fetch: control.fetch, now, webhookSecret: SECRET });
    expect(refused.ok).toBe(false);
    expect(refused.steps[0]).toEqual({ name: 'healthz', ok: false, detail: 'linear_not_configured' });
    expect(refused.steps.every((s) => !s.ok)).toBe(true);
  });

  it('linearLive preserves state on refusal or retry', async () => {
    const withSecret = fakeFetch(configuredWorker);
    await checkHealth({ connect: CONNECT, fetch: withSecret.fetch, now, webhookSecret: SECRET });
    const firstRun = withSecret.sent.map((r) => `${r.method} ${r.url} ${r.body ?? ''}`);
    const second = await checkHealth({ connect: CONNECT, fetch: withSecret.fetch, now, webhookSecret: SECRET });
    const secondRun = withSecret.sent.slice(4).map((r) => `${r.method} ${r.url} ${r.body ?? ''}`);
    expect(firstRun).toHaveLength(4);
    expect(new Set(firstRun).size).toBe(4);
    expect(secondRun).toEqual(firstRun);
    expect(withSecret.sent).toHaveLength(8);

    const stale = withSecret.sent[3];
    expect(JSON.parse(stale?.body ?? '{}')).toEqual({ type: 'livecheck', webhookTimestamp: NOW - STALE_OFFSET_MS });
    expect(withSecret.sent[2]?.headers['Linear-Signature']).toBe('0'.repeat(64));

    // A refused step is not re-sent, and without a secret the stale step is a named failure.
    const refusing = fakeFetch(() => ({ status: 401, body: { error: TOKEN_IN_BODY } }));
    const noSecret = await checkHealth({ connect: CONNECT, fetch: refusing.fetch, now, webhookSecret: undefined });
    expect(refusing.sent).toHaveLength(3);
    expect(new Set(refusing.sent.map((r) => `${r.method} ${r.url}`)).size).toBe(3);
    expect(noSecret.steps[3]).toEqual({ name: 'webhook-stale', ok: false, detail: 'no webhook secret' });

    for (const step of [...second.steps, ...noSecret.steps]) expect(step.detail).not.toContain(TOKEN_IN_BODY);
  });

  it('reports an unreachable Worker as a named failure without retrying', async () => {
    let calls = 0;
    const fetch = async () => {
      calls += 1;
      throw new TypeError('fetch failed');
    };
    const result = await checkHealth({ connect: CONNECT, fetch, now, webhookSecret: SECRET });
    expect(calls).toBe(4);
    expect(result.ok).toBe(false);
    expect(result.steps.map((s) => s.detail)).toEqual(['unreachable', 'unreachable', 'unreachable', 'unreachable']);
  });
});

describe('linear live check: Linear queries', () => {
  it('sessionTimeline sorts activities and measures the first delay', async () => {
    const { fetch, sent } = fakeFetch(() => ({
      status: 200,
      body: {
        data: {
          agentSession: {
            id: 'sess-1',
            createdAt: '2026-12-14T10:00:00.000Z',
            activities: {
              nodes: [
                { id: 'act-2', createdAt: '2026-12-14T10:00:09.000Z', content: { __typename: 'AgentActivityResponseContent', body: 'private' } },
                { id: 'act-1', createdAt: '2026-12-14T10:00:03.500Z', content: { __typename: 'AgentActivityThoughtContent', body: 'private' } },
                { id: 'act-0', createdAt: '2026-12-14T10:00:00.000Z', content: { __typename: 'AgentActivityPromptContent', body: 'private' } },
              ],
            },
          },
        },
      },
    }));
    const timeline = await sessionTimeline({ sessionId: 'sess-1', apiKey: 'key-from-file', fetch });
    expect(timeline).toEqual({
      sessionId: 'sess-1',
      createdAt: '2026-12-14T10:00:00.000Z',
      activities: [
        { id: 'act-0', type: 'AgentActivityPromptContent', createdAt: '2026-12-14T10:00:00.000Z' },
        { id: 'act-1', type: 'AgentActivityThoughtContent', createdAt: '2026-12-14T10:00:03.500Z' },
        { id: 'act-2', type: 'AgentActivityResponseContent', createdAt: '2026-12-14T10:00:09.000Z' },
      ],
      firstActivityMs: 3500,
    });
    expect(JSON.stringify(timeline)).not.toContain('private');
    expect(sent[0]?.url).toBe('https://api.linear.app/graphql');
    expect(sent[0]?.headers['Authorization']).toBe('key-from-file');
    expect(JSON.parse(sent[0]?.body ?? '{}').variables).toEqual({ id: 'sess-1' });
  });

  it('sessionTimeline throws the GraphQL error when Linear refuses', async () => {
    const { fetch } = fakeFetch(() => ({ status: 200, body: { errors: [{ message: 'Entity not found' }], data: null } }));
    await expect(sessionTimeline({ sessionId: 'nope', apiKey: 'k', fetch })).rejects.toThrow('Entity not found');
  });

  it('probeQueries reports GraphQL errors per query', async () => {
    const { fetch, sent } = fakeFetch((req) => {
      const { query } = JSON.parse(req.body ?? '{}') as { query: string };
      if (query.includes('issue(id:')) return { status: 200, body: { data: { issue: { id: 'uuid-1', delegate: null } } } };
      return { status: 400, body: { errors: [{ message: 'Unknown type "CandidateRepository"' }] } };
    });
    const result = await probeQueries({ apiKey: 'k', fetch, identifier: 'LLC-1' });
    expect(result.ic1).toEqual({ ok: true, errors: [], delegateNull: true });
    expect(result.ic2).toEqual({ ok: false, errors: ['Unknown type "CandidateRepository"'], suggestions: null });
    expect(sent).toHaveLength(2);
    const ic2 = JSON.parse(sent[1]?.body ?? '{}') as { query: string; variables: { issueId: string; candidates: unknown[] } };
    expect(ic2.query).toContain('[CandidateRepository!]!');
    expect(ic2.variables.issueId).toBe('uuid-1');
    expect(ic2.variables.candidates).toHaveLength(1);

    const missing = fakeFetch(() => ({ status: 200, body: { errors: [{ message: 'Entity not found: Issue' }], data: null } }));
    const refused = await probeQueries({ apiKey: 'k', fetch: missing.fetch, identifier: 'LLC-404' });
    expect(refused.ic1).toEqual({ ok: false, errors: ['Entity not found: Issue'], delegateNull: null });
    expect(refused.ic2).toEqual({ ok: false, errors: ['no issue uuid'], suggestions: null });
    expect(missing.sent).toHaveLength(1);
  });
});

describe('linear live check: scan', () => {
  it('scanText reports lines without the matched text', () => {
    const text = ['clean line', 'token lin_oauth_abc123 here', '{"accessToken":"x"}', 'ok', '{"agentActivity":{"body":"hi"}}'].join('\n');
    const findings = scanText(text);
    expect(findings).toEqual([
      { pattern: 'lin_oauth_', line: 2 },
      { pattern: '"accessToken"', line: 3 },
      { pattern: '"agentActivity"', line: 5 },
    ]);
    expect(JSON.stringify(findings)).not.toContain('abc123');
    expect(scanText('ok   healthz\nok   webhook-stale\n')).toEqual([]);
  });
});
