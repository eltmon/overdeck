/**
 * PAN-5754 WI-14 (D-16): hook and self-report routes accept the internal token or an
 * agent token that speaks only for itself. Real access-token registry and internal
 * token under a temporary OVERDECK_HOME.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

const originalHome = process.env.OVERDECK_HOME;
const home = mkdtempSync(join(tmpdir(), 'pan-5754-self-auth-'));
process.env.OVERDECK_HOME = home;
const INTERNAL = 'a1'.repeat(32);

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } = await import('../../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests } = await import('../../../../lib/internal-token.js');
const { validateAgentRuntimeEventAuth } = await import('../agents/shared.js');
const { authorizeControlAck, authorizeInternalOrSessionOwner, refuseAgentAutoComplete, refuseCompletePlanning } = await import('../self-or-internal.js');

function request(headers: Record<string, string> = {}) {
  return HttpServerRequest.fromWeb(new Request('http://dashboard.test/api/x', { method: 'POST', headers }));
}

async function agentToken(agentId: string, role: string, agentKind: 'agent' | 'conversation' = 'agent', scopes: string[] = ['tell', 'operate']) {
  const { token } = await createAccessToken({ name: `agent:${role}:${agentId}`, kind: 'token', scopes: scopes as never, agentId, agentKind, role });
  return { authorization: `Bearer ${token}` };
}

async function status(result: { ok: boolean; response?: unknown }): Promise<{ status: number; body: unknown } | 'ok'> {
  if (result.ok) return 'ok';
  const raw = result.response as { status: number; body: { body?: Uint8Array } };
  return { status: raw.status, body: raw.body.body ? JSON.parse(new TextDecoder().decode(raw.body.body)) : null };
}

beforeEach(() => {
  writeFileSync(join(home, 'internal-token'), INTERNAL, { mode: 0o600 });
  _resetInternalTokenCacheForTests();
  _resetAccessTokensForTests();
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  rmSync(join(home, 'access-tokens.json'), { force: true });
});

afterAll(() => {
  _resetInternalTokenCacheForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe('runtime-event routes accept a self agent token (heartbeat, work-complete, stuck, plan-checklist, permission request)', () => {
  it("passes agent A's own token for A, also given as a bare issue id", async () => {
    const headers = await agentToken('agent-pan-1', 'work');
    expect(await status(await validateAgentRuntimeEventAuth(request(headers), 'agent-pan-1'))).toBe('ok');
    expect(await status(await validateAgentRuntimeEventAuth(request(headers), 'PAN-1'))).toBe('ok');
  });

  it("refuses agent A's token for agent B with 403 not-self", async () => {
    const headers = await agentToken('agent-pan-1', 'work');
    expect(await status(await validateAgentRuntimeEventAuth(request(headers), 'agent-pan-2'))).toEqual({
      status: 403,
      body: expect.objectContaining({ code: 'not-self' }),
    });
  });

  it('keeps the internal token and refuses no credential', async () => {
    expect(await status(await validateAgentRuntimeEventAuth(request({ 'x-overdeck-internal-token': INTERNAL }), 'agent-pan-2'))).toBe('ok');
    expect(await status(await validateAgentRuntimeEventAuth(request(), 'agent-pan-2'))).toMatchObject({ status: 403 });
  });

  it('accepts a conversation token for its own tmux session', async () => {
    const headers = await agentToken('lane-c1', 'worker', 'conversation');
    // tokenSpeaksFor also accepts the conversation name itself without a lookup.
    expect(await status(await validateAgentRuntimeEventAuth(request(headers), 'lane-c1'))).toBe('ok');
  });
});

describe('session-keyed hook routes (user-prompt-submit, turn-complete, memory, permission-event)', () => {
  const owners: Record<string, string> = { 'session-a': 'agent-pan-1', 'session-b': 'agent-pan-2', 'session-f': 'agent-pan-1' };
  const resolve = async (sessionId: string) => owners[sessionId] ?? null;
  const conversationOwners: Record<string, string> = { 'session-c': 'lane-c1', 'session-d': 'agent-pan-1', 'session-f': 'lane-c1' };
  const deps = { conversationTmuxSession: () => null, conversationNameForSession: (s: string) => conversationOwners[s] ?? null };

  it("passes A's token with A's own session", async () => {
    const headers = await agentToken('agent-pan-1', 'work');
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-a', resolve, null, deps))).toBe('ok');
  });

  it("refuses A's token carrying B's session_id with 403 not-self", async () => {
    const headers = await agentToken('agent-pan-1', 'work');
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-b', resolve, null, deps))).toMatchObject({
      status: 403,
      body: { code: 'not-self' },
    });
  });

  it('refuses an agent token for a session with no owner, or one claiming another agent', async () => {
    const headers = await agentToken('agent-pan-1', 'work');
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-z', resolve, null, deps))).toMatchObject({ status: 403 });
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-a', resolve, 'agent-pan-2', deps))).toMatchObject({ status: 403 });
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-z', resolve, 'agent-pan-2', deps))).toMatchObject({ status: 403 });
  });

  it("passes a fresh, not yet indexed session when the body claims the token's own agent, never another owner's session", async () => {
    const headers = await agentToken('agent-pan-1', 'work');
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-new', resolve, 'agent-pan-1', deps))).toBe('ok');
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-b', resolve, 'agent-pan-1', deps))).toMatchObject({ status: 403 });
  });

  it("passes a lane conversation's token for its own session", async () => {
    const headers = await agentToken('lane-c1', 'worker', 'conversation');
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-c', resolve, null, deps))).toBe('ok');
  });

  it("refuses an unsafe session id (path traversal) even when the body claims the token's own agent (PAN-6287)", async () => {
    const headers = await agentToken('agent-pan-1', 'work');
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), '../x/victim', resolve, 'agent-pan-1', deps))).toMatchObject({
      status: 403,
      body: { code: 'not-self' },
    });
  });

  it("refuses an agent token whose session is recorded only for a conversation of the other kind (PAN-6287)", async () => {
    const headers = await agentToken('agent-pan-1', 'work');
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-c', resolve, null, deps))).toMatchObject({ status: 403 });
  });

  it("refuses a conversation token whose session is recorded only for an agent (PAN-6287)", async () => {
    const headers = await agentToken('lane-c1', 'worker', 'conversation');
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-a', resolve, null, deps))).toMatchObject({ status: 403 });
  });

  it("refuses an agent token whose session is recorded for its own agent and also for another conversation (PAN-6287)", async () => {
    const headers = await agentToken('agent-pan-1', 'work');
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-f', resolve, null, deps))).toMatchObject({ status: 403 });
  });

  it("accepts an agent token whose session is recorded only for a conversation named as the agent (PAN-6287)", async () => {
    const headers = await agentToken('agent-pan-1', 'work');
    expect(await status(await authorizeInternalOrSessionOwner(request(headers), 'session-d', resolve, null, deps))).toBe('ok');
  });

  it('keeps the internal token for any session, including an unsafe one, and answers 401 with no credential', async () => {
    expect(await status(await authorizeInternalOrSessionOwner(request({ 'x-overdeck-internal-token': INTERNAL }), 'session-z', resolve, null, deps))).toBe('ok');
    expect(await status(await authorizeInternalOrSessionOwner(request({ 'x-overdeck-internal-token': INTERNAL }), '../x/victim', resolve, null, deps))).toBe('ok');
    expect(await status(await authorizeInternalOrSessionOwner(request(), 'session-a', resolve, null, deps))).toMatchObject({ status: 401 });
  });
});

describe('complete-planning credential check (WI-14)', () => {
  const callerDeps = {
    getAgentState: (id: string) => (id === 'planning-pan-1' || id === 'agent-pan-1' ? { workspace: '/w', issueId: 'PAN-1' } : null),
    getConversationByName: () => null,
  };
  const refusal = (r: unknown) => (r === null ? null : (r as { status: number }).status);

  it("accepts the issue's own planner token and refuses it for another issue", async () => {
    const headers = await agentToken('planning-pan-1', 'plan');
    expect(refuseCompletePlanning(request(headers), 'PAN-1', callerDeps)).toBeNull();
    expect(refusal(refuseCompletePlanning(request(headers), 'PAN-2', callerDeps))).toBe(403);
  });

  it('refuses a work-role token and a connector token with operate', async () => {
    expect(refusal(refuseCompletePlanning(request(await agentToken('agent-pan-1', 'work')), 'PAN-1', callerDeps))).toBe(403);
    const { token } = await createAccessToken({ name: 'connector', kind: 'token', scopes: ['operate', 'read:state'] });
    expect(refusal(refuseCompletePlanning(request({ authorization: `Bearer ${token}` }), 'PAN-1', callerDeps))).toBe(403);
  });

  it("accepts the issue's own work agent only while its inline plan is pending (PAN-7326)", async () => {
    const work = request(await agentToken('agent-pan-1', 'work'));
    expect(refuseCompletePlanning(work, 'PAN-1', callerDeps, { inlinePlanPending: true })).toBeNull();
    expect(refusal(refuseCompletePlanning(work, 'PAN-1', callerDeps, { inlinePlanPending: false }))).toBe(403);
    expect(refusal(refuseCompletePlanning(work, 'PAN-2', callerDeps, { inlinePlanPending: true }))).toBe(403);
    const { token } = await createAccessToken({ name: 'connector', kind: 'token', scopes: ['operate', 'read:state'] });
    expect(refusal(refuseCompletePlanning(request({ authorization: `Bearer ${token}` }), 'PAN-1', callerDeps, { inlinePlanPending: true }))).toBe(403);
  });

  it('keeps the internal token and an uncredentialed (gate-trusted local) request', () => {
    expect(refuseCompletePlanning(request({ 'x-overdeck-internal-token': INTERNAL }), 'PAN-1', callerDeps)).toBeNull();
    expect(refuseCompletePlanning(request(), 'PAN-1', callerDeps)).toBeNull();
  });
});

describe('pi extension routes (WI-27)', () => {
  const callerDeps = {
    getAgentState: (id: string) => ({ 'agent-pan-1-review': { workspace: '/w', issueId: 'PAN-1' }, 'agent-pan-1': { workspace: '/w', issueId: 'PAN-1' } } as Record<string, { workspace: string; issueId: string }>)[id] ?? null,
    getConversationByName: () => null,
  };

  it("control-ack: the agent's own token passes, another agent's token gets 403 not-self", async () => {
    const headers = await agentToken('agent-pan-1', 'work');
    expect(await status(authorizeControlAck(request(headers), 'agent-pan-1'))).toBe('ok');
    expect(await status(authorizeControlAck(request(headers), 'agent-pan-2'))).toMatchObject({ status: 403, body: { code: 'not-self' } });
  });

  it('control-ack: no credential (gate-trusted local) and the internal token pass; a plain tell token does not', async () => {
    expect(await status(authorizeControlAck(request(), 'agent-pan-2'))).toBe('ok');
    expect(await status(authorizeControlAck(request({ 'x-overdeck-internal-token': INTERNAL }), 'agent-pan-2'))).toBe('ok');
    const { token } = await createAccessToken({ name: 'phone-ish', kind: 'token', scopes: ['tell'] });
    expect(await status(authorizeControlAck(request({ authorization: `Bearer ${token}` }), 'agent-pan-2'))).toMatchObject({ status: 401 });
  });

  it('auto-complete: a work token gets 403; a review token for its own issue passes; non-agent credentials fall through', async () => {
    const work = refuseAgentAutoComplete(request(await agentToken('agent-pan-1', 'work')), 'PAN-1', callerDeps);
    expect((work as { status: number }).status).toBe(403);
    const reviewHeaders = await agentToken('agent-pan-1-review', 'review', 'agent', ['tell']);
    expect(refuseAgentAutoComplete(request(reviewHeaders), 'PAN-1', callerDeps)).toBeNull();
    expect((refuseAgentAutoComplete(request(reviewHeaders), 'PAN-2', callerDeps) as { status: number }).status).toBe(403);
    expect(refuseAgentAutoComplete(request({ 'x-overdeck-internal-token': INTERNAL }), 'PAN-1', callerDeps)).toBe('not-an-agent-token');
  });
});
