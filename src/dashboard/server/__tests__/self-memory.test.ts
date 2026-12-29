/**
 * PAN-4927 W-MEM1 (PAN-4940): the memory_add self route's argv building,
 * validation order, caller checks and running/done answers, with injected
 * deps (model: self-jobs-routes.test.ts's "self job handlers" block).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _setAgentIsolationEnabledForTests } from '../../../lib/agent-isolation/config.js';

import type { SelfCallerDeps } from '../self-caller.js';
import type { SelfJobRunInput, SelfJobRunResult } from '../services/self-jobs.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { createSelfJobs } from '../services/self-jobs.js';
import { requiredScopeFor } from '../route-scopes.js';
import { handleSelfMemoryAdd, handleSelfMemorySearch, memoryAddJobArgs, memorySearchJobArgs } from '../routes/self-memory.js';

const callerDeps: SelfCallerDeps = {
  getAgentState: (agentId) => (agentId === 'agent-pan-1' ? { workspace: '/w/agent-pan-1', issueId: 'PAN-1' } : null),
  getConversationByName: () => null,
};

const agentCredential = (agentId: string): DashboardCredential => ({
  kind: 'token',
  tokenId: `tok-${agentId}`,
  scopes: ['tell'],
  agentId,
  agentKind: 'agent',
  role: 'work',
});

const tokenCredentialNoAgent: DashboardCredential = { kind: 'token', tokenId: 'tok-x', scopes: ['tell'] } as DashboardCredential;

function controlledJobs() {
  const resolvers: Array<(result: SelfJobRunResult) => void> = [];
  let recordedInput: SelfJobRunInput | undefined;
  let next = 0;
  const jobs = createSelfJobs({
    runner: (input: SelfJobRunInput) => {
      recordedInput = input;
      return new Promise<SelfJobRunResult>((resolve) => resolvers.push(resolve));
    },
    newId: () => `job-${++next}`,
  });
  const finish = (index: number, result: Partial<SelfJobRunResult> = {}) =>
    resolvers[index]({ exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '', error: null, ...result });
  return { jobs, finish, getInput: () => recordedInput };
}

describe('memory_add job args', () => {
  it('builds the add argv from the body', () => {
    const result = memoryAddJobArgs({ id: 'my-fact', type: 'feedback', description: ' Decide fast. ', title: 'T', body: 'B', tags: ['a', 'b'] });
    expect(result).toEqual({
      ok: true,
      args: [
        { ref: 'my-fact' },
        { flag: 'type', value: 'feedback' },
        { flag: 'description', value: 'Decide fast.' },
        { flag: 'title', value: 'T' },
        { flag: 'body', value: 'B' },
        { flag: 'tags', value: 'a,b' },
        { switch: 'json' },
      ],
    });
  });

  it('type user defaults to the operator store; store machine switches; type user + store project is bad-request', () => {
    const userDefault = memoryAddJobArgs({ id: 'x', type: 'user', description: 'd' });
    expect(userDefault).toEqual({ ok: true, args: expect.arrayContaining([{ switch: 'user' }]) });
    expect((userDefault as { ok: true; args: unknown[] }).args.at(-1)).toEqual({ switch: 'json' });
    expect((userDefault as { ok: true; args: unknown[] }).args.at(-2)).toEqual({ switch: 'user' });

    const machine = memoryAddJobArgs({ id: 'x', type: 'feedback', description: 'd', store: 'machine' });
    expect((machine as { ok: true; args: unknown[] }).args.at(-2)).toEqual({ switch: 'machine' });

    const badCombo = memoryAddJobArgs({ id: 'x', type: 'user', description: 'd', store: 'project' });
    expect(badCombo).toEqual({ ok: false, error: 'user facts go in the operator store: store must be user or machine' });
  });

  it.each([
    [{ id: 'Bad_Id', type: 'feedback', description: 'd' }],
    [{ id: '-x', type: 'feedback', description: 'd' }],
    [{ id: 'x', type: 'note', description: 'd' }],
    [{ id: 'x', type: 'feedback', description: '' }],
    [{ id: 'x', type: 'feedback', description: 'a'.repeat(201) }],
    [{ id: 'x', type: 'feedback', description: 'a\nb' }],
    [{ id: 'x', type: 'feedback', description: 'd', body: 'a'.repeat(16_385) }],
    [{ id: 'x', type: 'feedback', description: 'd', tags: ['a,b'] }],
    [{ id: 'x', type: 'feedback', description: 'd', tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }],
    [{ id: 'x', type: 'project', description: 'd', citations: 'issue:PAN-1' }],
    [{ id: 'x', type: 'project', description: 'd', citations: [1] }],
    [{ id: 'x', type: 'project', description: 'd', citations: [''] }],
    [{ id: 'x', type: 'project', description: 'd', citations: ['issue:PAN-1 and more'] }],
    [{ id: 'x', type: 'project', description: 'd', citations: [`https://example.com/${'a'.repeat(500)}`] }],
    [{ id: 'x', type: 'project', description: 'd', citations: Array.from({ length: 11 }, (_, i) => `issue:PAN-${i}`) }],
  ])('refuses a bad field: %j', (body) => {
    const result = memoryAddJobArgs(body as Record<string, unknown>);
    expect(result.ok).toBe(false);
  });
});

describe('handleSelfMemoryAdd', () => {
  it('starts the job with one --cite for each citation, in order, and none for a bad list', async () => {
    const { jobs, getInput } = controlledJobs();
    const body = { id: 'x', type: 'project', description: 'd', citations: ['a b'] };
    const refused = await handleSelfMemoryAdd(agentCredential('agent-pan-1'), JSON.stringify(body), undefined, { jobs, caller: callerDeps });
    expect(refused).toMatchObject({ status: 400, body: { code: 'bad-request' } });
    expect(getInput()).toBeUndefined();

    body.citations = ['src/x.ts:2-4', 'issue:PAN-1'];
    void handleSelfMemoryAdd(agentCredential('agent-pan-1'), JSON.stringify(body), undefined, { jobs, caller: callerDeps });
    await vi.waitFor(() => expect(getInput()).toBeDefined());
    expect(getInput()!.argv.filter((arg) => arg.startsWith('--cite'))).toEqual(['--cite=src/x.ts:2-4', '--cite=issue:PAN-1']);
  });

  it('refuses a non-agent caller before parsing the body', async () => {
    const { jobs } = controlledJobs();
    const notAgent = await handleSelfMemoryAdd(tokenCredentialNoAgent, '{}', undefined, { jobs, caller: callerDeps });
    expect(notAgent).toEqual({ status: 403, body: { error: 'self routes need an agent token', code: 'not-an-agent-token' } });

    const gone = await handleSelfMemoryAdd(agentCredential('agent-pan-9'), '{}', undefined, { jobs, caller: callerDeps });
    expect(gone).toEqual({ status: 404, body: { error: 'the agent for this token no longer exists', code: 'agent-gone' } });
  });

  it('refuses a non-object body with 400 bad-body, before any job', async () => {
    const { jobs } = controlledJobs();
    for (const bodyText of ['[]', 'not json']) {
      const result = await handleSelfMemoryAdd(agentCredential('agent-pan-1'), bodyText, undefined, { jobs, caller: callerDeps });
      expect(result).toEqual({ status: 400, body: { error: 'body must be a JSON object', code: 'bad-body' } });
    }
  });

  it('refuses bad fields with 400 bad-request before any job', async () => {
    const { jobs, getInput } = controlledJobs();
    const result = await handleSelfMemoryAdd(
      agentCredential('agent-pan-1'),
      JSON.stringify({ id: 'x', type: 'note', description: 'd' }),
      undefined,
      { jobs, caller: callerDeps },
    );
    expect(result.status).toBe(400);
    expect((result.body as { code: string }).code).toBe('bad-request');
    expect(getInput()).toBeUndefined();
  });

  it('starts the job in the caller cwd with the caller identity, and answers done', async () => {
    const { jobs, finish, getInput } = controlledJobs();
    const promise = handleSelfMemoryAdd(
      agentCredential('agent-pan-1'),
      JSON.stringify({ id: 'my-fact', type: 'feedback', description: 'Decide fast.' }),
      undefined,
      { jobs, caller: callerDeps },
    );
    finish(0);
    const result = await promise;
    expect(result.status).toBe(200);
    expect((result.body as { status: string }).status).toBe('done');
    const input = getInput();
    expect(input?.cwd).toBe('/w/agent-pan-1');
    expect(input?.env.OVERDECK_AGENT_ID).toBe('agent-pan-1');
    expect(input?.args.slice(1)).toEqual(['memory', 'add', 'my-fact', '--type=feedback', '--description=Decide fast.', '--json']);
  });

  it('answers running with next at 50 s', async () => {
    vi.useFakeTimers();
    try {
      const { jobs } = controlledJobs();
      const promise = handleSelfMemoryAdd(
        agentCredential('agent-pan-1'),
        JSON.stringify({ id: 'my-fact', type: 'feedback', description: 'Decide fast.' }),
        undefined,
        { jobs, caller: callerDeps },
      );
      await vi.advanceTimersByTimeAsync(50_000);
      const result = await promise;
      expect(result.status).toBe(200);
      const body = result.body as { status: string; jobId: string; next: unknown };
      expect(body.status).toBe('running');
      expect(body.next).toEqual({ tool: 'wait_job', arguments: { jobId: body.jobId } });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('memory_search job args', () => {
  it('builds the search argv: limit, --facts, --json, then the query after --', () => {
    const result = memorySearchJobArgs({ query: 'decide' });
    expect(result).toEqual({
      ok: true,
      args: [{ flag: 'limit', value: '10' }, { switch: 'facts' }, { switch: 'json' }, { rest: ['decide'] }],
    });

    const withLimit = memorySearchJobArgs({ query: 'decide', limit: 5 });
    expect(withLimit).toEqual({
      ok: true,
      args: [{ flag: 'limit', value: '5' }, { switch: 'facts' }, { switch: 'json' }, { rest: ['decide'] }],
    });
  });

  it.each([
    [{ limit: 10 }],
    [{ query: '' }],
    [{ query: 'a'.repeat(501) }],
    [{ query: 'decide', limit: 0 }],
    [{ query: 'decide', limit: 21 }],
    [{ query: 'decide', limit: 1.5 }],
  ])('refuses a bad field: %j', (body) => {
    expect(memorySearchJobArgs(body as Record<string, unknown>).ok).toBe(false);
  });
});

describe('handleSelfMemorySearch', () => {
  it('starts the search job in the caller cwd, and answers done', async () => {
    const { jobs, finish, getInput } = controlledJobs();
    const promise = handleSelfMemorySearch(
      agentCredential('agent-pan-1'),
      JSON.stringify({ query: 'decide' }),
      undefined,
      { jobs, caller: callerDeps },
    );
    finish(0, { stdout: '{"facts":[],"observations":[]}' });
    const result = await promise;
    expect(result.status).toBe(200);
    expect((result.body as { status: string }).status).toBe('done');
    const input = getInput();
    expect(input?.cwd).toBe('/w/agent-pan-1');
    expect(input?.args.slice(1)).toEqual(['memory', 'search', '--limit=10', '--facts', '--json', '--', 'decide']);
  });

  it('refuses a non-agent caller and a bad body before any job', async () => {
    const { jobs } = controlledJobs();
    const notAgent = await handleSelfMemorySearch(tokenCredentialNoAgent, '{"query":"decide"}', undefined, { jobs, caller: callerDeps });
    expect(notAgent).toEqual({ status: 403, body: { error: 'self routes need an agent token', code: 'not-an-agent-token' } });

    const badBody = await handleSelfMemorySearch(agentCredential('agent-pan-1'), 'not json', undefined, { jobs, caller: callerDeps });
    expect(badBody).toEqual({ status: 400, body: { error: 'body must be a JSON object', code: 'bad-body' } });
  });

  it('refuses a bad query with 400 bad-request before any job', async () => {
    const { jobs, getInput } = controlledJobs();
    const result = await handleSelfMemorySearch(agentCredential('agent-pan-1'), JSON.stringify({ query: '' }), undefined, { jobs, caller: callerDeps });
    expect(result.status).toBe(400);
    expect((result.body as { code: string }).code).toBe('bad-request');
    expect(getInput()).toBeUndefined();
  });
});

describe('the gate', () => {
  it('needs tell for POST /api/self/memory/facts', () => {
    expect(requiredScopeFor('POST', '/api/self/memory/facts')).toBe('tell');
  });

  it('needs read:state for POST /api/self/memory/search', () => {
    expect(requiredScopeFor('POST', '/api/self/memory/search')).toBe('read:state');
  });
});

describe('memory_add from an isolated agent (PAN-5754)', () => {
  beforeEach(() => _setAgentIsolationEnabledForTests(true));
  afterEach(() => _setAgentIsolationEnabledForTests(null));

  it.each([
    [{ store: 'user' }],
    [{ store: 'machine' }],
    [{ type: 'user' }],
  ])('refuses the operator and machine stores (%o) with 403, starting no job', async (extra) => {
    const { jobs, getInput } = controlledJobs();
    const body = JSON.stringify({ id: 'my-fact', type: 'feedback', description: 'd', ...extra });
    const result = await handleSelfMemoryAdd(agentCredential('agent-pan-1'), body, undefined, { jobs, caller: callerDeps });
    expect(result).toMatchObject({ status: 403, body: { code: 'store-not-allowed' } });
    expect(getInput()).toBeUndefined();
  });

  it('still writes the project store', async () => {
    const { jobs, finish, getInput } = controlledJobs();
    const promise = handleSelfMemoryAdd(agentCredential('agent-pan-1'), JSON.stringify({ id: 'my-fact', type: 'feedback', description: 'd' }), undefined, { jobs, caller: callerDeps });
    finish(0, { stdout: '{}' });
    await promise;
    expect(getInput()?.args).not.toContain('--user');
  });
});
