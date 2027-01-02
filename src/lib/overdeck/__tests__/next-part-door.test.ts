/**
 * The door from a merged part to the plan of the next one (PAN-8466): what it refuses, what it
 * records, and what the server does after the answer. The workspace and its journal are real; the
 * forge, the terminal and the planner start are injected.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isAutoCommitExcludedPath } from '../../cloister/merge-agent.js';
import { appendPipelineEntry, pipelineJournalPath, readPipelineJournal } from '../../cloister/pipeline-journal.js';
import { POST_MERGE_PAUSE_REASON } from '../../cloister/post-merge-agent-release.js';
import { readNextPart } from '../../planning/next-part.js';
import { requestNextPart, startPlannerThroughRoute, type NextPartDeps } from '../next-part-door.js';

const PART = '**Issue:** #1\n\nPart of #1: the first half.';
const WHOLE = '**Issue:** #1\n\nEverything.';

let workspace: string;
let calls: string[];
let alive: Set<string>;
let emitted: Array<Parameters<NextPartDeps['emit']>[0]>;

function deps(extra: Partial<NextPartDeps> = {}): NextPartDeps {
  const step = (name: string) => { calls.push(name); };
  return {
    unsupported: () => null,
    workspacePath: () => workspace,
    isIssueClosed: async () => false,
    readPullRequest: async () => ({ number: 8420, url: 'https://github.com/o/r/pull/8420', merged: true }),
    readPullRequestBody: async () => PART,
    postMergeRuns: () => false,
    readPlanItems: () => [{ id: 'one', status: 'completed' }, { id: 'two', status: 'cancelled' }],
    readAgent: () => ({ paused: true, pausedReason: POST_MERGE_PAUSE_REASON, startedBy: 'operator:cli:pan-start' }),
    isAlive: async (id) => (alive.has(id) ? { alive: true } : { alive: false, reason: 'no-session' }) as never,
    syncMain: async () => { step('sync-main'); return { success: true }; },
    stopAgent: async (id) => { step(`stop ${id}`); alive.delete(id); },
    resetPostMergeState: (id) => step(`reset ${id}`),
    startPlanner: async (_id, startedBy) => { step(`plan ${startedBy}`); return { ok: true }; },
    clearPostMergePause: () => step('unpause'),
    clearSessionPointers: async () => step('pointers'),
    removeCompletionMarkers: async () => step('markers'),
    resumeAgent: async (_id, message) => { step(`resume: ${message}`); return { success: true, messageDelivered: true }; },
    emit: (entry) => { emitted.push(entry); },
    ...extra,
  };
}

const ask = (extra: Partial<NextPartDeps> = {}, callerAgentId: string | null = 'agent-pan-1') => requestNextPart('PAN-1', { callerAgentId }, deps(extra));
const journal = () => readPipelineJournal(workspace).filter(({ type }) => type === 'part.next-requested');

/** Runs `finish` to its end, over the waits between the planner starts. */
async function finished(answer: Awaited<ReturnType<typeof ask>>): Promise<void> {
  const done = answer.finish!();
  await vi.runAllTimersAsync();
  await done;
}

beforeEach(() => {
  vi.useFakeTimers();
  workspace = mkdtempSync(join(tmpdir(), 'pan-8466-door-'));
  mkdirSync(join(workspace, '.overdeck'));
  calls = [];
  emitted = [];
  alive = new Set(['agent-pan-1']);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

describe('pan plan next-part: the request (PAN-8466)', () => {
  it('records the part and answers 202 while the work session still runs', async () => {
    const answer = await ask();
    expect(answer).toMatchObject({ status: 202, body: { part: 2, mergedPart: 1, mergedPr: 8420 } });
    expect((answer.body as { message: string }).message).toBe(
      'Part 1 (#8420) is merged. This session ends now. The planner starts, and a new work agent builds part 2 after the plan is final.',
    );
    expect(journal().map(({ data }) => data)).toEqual([
      { part: 2, mergedPart: 1, mergedPr: 8420, mergedPrUrl: 'https://github.com/o/r/pull/8420', closedItems: ['one', 'two'] },
    ]);
    expect(calls).toEqual(['sync-main']);
    await finished(answer);
  });

  const conflict = { success: false, conflictFiles: ['a.ts', 'b.ts'] };
  const paused = { paused: true, pausedReason: 'waits for a decision' };
  it.each<[string, number, string, RegExp, Partial<NextPartDeps>, string?]>([
    ['another agent', 403, 'not-this-agent', /agent-pan-1/, {}, 'agent-pan-2'],
    ['a swarm slot of the ticket', 403, 'not-this-agent', /agent-pan-1/, {}, 'agent-pan-1-slot-1'],
    ['an unsupported project', 409, 'not-supported', /several repositories.*follow-up ticket/, { unsupported: () => 'its project has several repositories' }],
    ['a closed ticket', 409, 'issue-closed', /follow-up ticket/, { isIssueClosed: async () => true }],
    ['a forge without an answer', 503, 'pr-unreadable', /again in a minute/, { readPullRequest: async () => undefined }],
    ['a body that was not read', 503, 'pr-unreadable', /#8420.*again in a minute/, { readPullRequestBody: async () => null }],
    ['an open pull request', 409, 'part-not-merged', /#9 .*still open/, { readPullRequest: async () => ({ number: 9, url: '', merged: false }) }],
    ['no merged pull request', 409, 'part-not-merged', /pan done PAN-1/, { readPullRequest: async () => null }],
    ['a pull request that finished the ticket', 409, 'ticket-finished', /follow-up ticket/, { readPullRequestBody: async () => WHOLE }],
    ['a merge whose steps still run', 503, 'merge-not-settled', /#8420.*again in a minute/, { postMergeRuns: () => true }],
    ['open items', 409, 'items-open', /: two, three\./, { readPlanItems: () => [{ id: 'one', status: 'completed' }, { id: 'two', status: 'pending' }, { id: 'three', status: null }] }],
    ['the pause of somebody', 409, 'paused', /waits for a decision.*who paused the agent/, { readAgent: () => paused }],
    ['a conflict with main', 409, 'main-conflict', /a\.ts, b\.ts.*git merge origin\/main/, { syncMain: async () => conflict }],
  ])('refuses %s with %i %s, and stops and records nothing', async (_name, status, code, text, extra, caller) => {
    const answer = await ask(extra, caller);
    expect(answer).toMatchObject({ status, body: { code } });
    expect((answer.body as { error: string }).error).toMatch(text);
    expect((answer.body as { error: string }).error).not.toMatch(/ask the operator/i);
    expect(answer.finish).toBeUndefined();
    expect(calls.filter((call) => call !== 'sync-main')).toEqual([]);
    expect(journal()).toEqual([]);
    // Nothing holds the ticket after a refusal.
    const next = await ask();
    expect(next.status).toBe(202);
    await finished(next);
  });

  it('waits for the entry of a fresh merge, which would end the recorded part, but not for ever', async () => {
    const mergedAt = new Date().toISOString();
    const fresh = { readPullRequest: async () => ({ number: 8420, url: 'https://github.com/o/r/pull/8420', merged: true, mergedAt }) };
    // The entry of an earlier part is not the one of this merge.
    appendPipelineEntry(workspace, { type: 'merge.completed', issueId: 'PAN-1' });
    vi.setSystemTime(Date.now() + 5 * 60_000);
    const late = { readPullRequest: async () => ({ number: 8420, url: 'https://github.com/o/r/pull/8420', merged: true, mergedAt: new Date().toISOString() }) };
    expect(await ask(late)).toMatchObject({ status: 503, body: { code: 'merge-not-settled' } });
    expect(journal()).toEqual([]);

    // With its entry the merge is settled, and the request stays recorded.
    const settled = await ask(fresh);
    expect(settled.status).toBe(202);
    expect(readNextPart(workspace)).toMatchObject({ part: 2 });
    await finished(settled);
  });

  it('goes on after ten minutes when the entry of the merge never came', async () => {
    const mergedAt = new Date().toISOString();
    const lost = { readPullRequest: async () => ({ number: 8420, url: 'https://github.com/o/r/pull/8420', merged: true, mergedAt }) };
    expect(await ask(lost)).toMatchObject({ body: { code: 'merge-not-settled' } });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const answer = await ask(lost);
    expect(answer.status).toBe(202);
    await finished(answer);
  });

  it('refuses a live planner, and a second request beside the first', async () => {
    alive.add('planning-pan-1');
    expect(await ask()).toMatchObject({ status: 409, body: { code: 'planner-running' } });
    alive.delete('planning-pan-1');

    const answers = await Promise.all([ask(), ask()]);
    expect(answers.map(({ status }) => status).sort()).toEqual([202, 409]);
    const accepted = answers.find(({ status }) => status === 202)!;
    expect(await ask()).toMatchObject({ status: 409, body: { code: 'planner-running' } });
    await finished(accepted);
    expect(journal()).toHaveLength(1);
  });

  it('refuses with not-recorded when the entry cannot be read back, and leaves the notes in place', async () => {
    writeFileSync(join(workspace, '.overdeck', 'next-part.md'), 'my proposal');
    mkdirSync(pipelineJournalPath(workspace));
    const answer = await ask();
    expect(answer).toMatchObject({ status: 503, body: { code: 'not-recorded' } });
    expect((answer.body as { error: string }).error).toMatch(/pan ask PAN-1/);
    expect(answer.finish).toBeUndefined();
    expect(calls).toEqual(['sync-main']);
    expect(readFileSync(join(workspace, '.overdeck', 'next-part.md'), 'utf-8')).toBe('my proposal');
  });

  it('accepts an operator, a conversation and an agent that is not paused', async () => {
    const answer = await ask({ readAgent: () => null }, null);
    expect(answer.status).toBe(202);
    await finished(answer);
    const again = await ask({}, 'conv-flywheel');
    expect(again.status).toBe(202);
    await finished(again);
  });

  it('keeps the notes for the part that they are for, and never commits them', async () => {
    writeFileSync(join(workspace, '.overdeck', 'next-part.md'), 'my proposal');
    const answer = await ask({
      syncMain: async () => {
        // The merge of main commits a dirty tree; the notes still lie in their first place then.
        expect(existsSync(join(workspace, '.overdeck', 'next-part.md'))).toBe(true);
        return { success: true };
      },
    });
    await finished(answer);
    expect(readNextPart(workspace)?.notes).toBe('.overdeck/part-2-notes.md');
    expect(readFileSync(join(workspace, '.overdeck', 'part-2-notes.md'), 'utf-8')).toBe('my proposal');
    expect(existsSync(join(workspace, '.overdeck', 'next-part.md'))).toBe(false);
    for (const file of ['.overdeck/next-part.md', '.overdeck/part-2-notes.md']) expect(isAutoCommitExcludedPath(file)).toBe(true);

    await finished(await ask());
    expect(readNextPart(workspace)).toMatchObject({ part: 2, notes: '.overdeck/part-2-notes.md' });
  });

  it('does not take a link for the notes', async () => {
    writeFileSync(join(workspace, 'secret'), 'token');
    symlinkSync(join(workspace, 'secret'), join(workspace, '.overdeck', 'next-part.md'));
    await finished(await ask());
    expect(readNextPart(workspace)).not.toHaveProperty('notes');
    expect(existsSync(join(workspace, '.overdeck', 'part-2-notes.md'))).toBe(false);
  });

  it('counts the next merged part, and refuses while it is built without a merge of its own', async () => {
    await finished(await ask());
    const planned = () => [{ id: 'three', status: 'completed' }];
    expect(await ask({ readPlanItems: planned })).toMatchObject({ status: 409, body: { code: 'part-not-merged' } });
    appendPipelineEntry(workspace, { type: 'merge.completed', issueId: 'PAN-1' });
    const answer = await ask({ readPlanItems: planned, readPullRequest: async () => ({ number: 8431, url: '', merged: true }) });
    expect(answer).toMatchObject({ status: 202, body: { part: 3, mergedPart: 2, mergedPr: 8431 } });
    await finished(answer);
  });
});

describe('pan plan next-part: after the answer (PAN-8466)', () => {
  it('stops the session, starts the planner, and only then clears the way for a fresh agent', async () => {
    await finished(await ask());
    expect(calls).toEqual([
      'sync-main', 'stop agent-pan-1', 'reset PAN-1', 'reset pan-1', 'plan planning-auto-handoff', 'unpause', 'pointers', 'markers',
    ]);
    expect(emitted).toEqual([]);
  });

  it('keeps a start by the Flywheel a start by the Flywheel', async () => {
    await finished(await ask({ readAgent: () => ({ startedBy: 'flywheel:RUN-4' }) }));
    expect(calls).toContain('plan flywheel:conv-flywheel');
  });

  it('tries the stop twice and hands the ticket back when the session lives on', async () => {
    await finished(await ask({ stopAgent: async () => { calls.push('stop'); } }));
    expect(calls.slice(0, 4)).toEqual(['sync-main', 'stop', 'stop', 'unpause']);
    expect(calls[4]).toMatch(/^resume: .*could not be ended/);
  });

  it('does not take an unreadable terminal for an ended session', async () => {
    await finished(await ask({ isAlive: async (id) => ({ alive: false, reason: id === 'agent-pan-1' ? 'runtime-indeterminate' : 'no-session' }) as never }));
    expect(calls.some((call) => call.startsWith('plan '))).toBe(false);
  });

  it('starts the planner three times, after 5 and 30 seconds, and resumes the work agent with the reason', async () => {
    const at: number[] = [];
    vi.setSystemTime(0);
    const startPlanner = async () => { at.push(Date.now()); return { ok: false, reason: 'no model' }; };
    await finished(await ask({ startPlanner }));
    expect(at).toEqual([0, 5_000, 35_000]);
    expect(calls.slice(-2)).toEqual(['unpause', 'resume: The planner for part 2 did not start: no model. Run pan plan next-part PAN-1 again.']);
    expect(calls).not.toContain('pointers');
    expect(emitted).toEqual([]);

    // The resumed agent asks again: the same part, and the end of the loop.
    calls = [];
    alive.add('agent-pan-1');
    const second = await ask({ startPlanner: async () => { throw new Error('refused'); } });
    expect(second).toMatchObject({ status: 202, body: { part: 2, mergedPart: 1 } });
    await finished(second);
    expect(calls.some((call) => call.startsWith('resume'))).toBe(false);
    expect(emitted).toEqual([expect.objectContaining({ needsYou: true, audience: 'feed', issueId: 'PAN-1', details: 'refused' })]);

    // A later run that works takes the entry out of "needs you": the same id, without the flag.
    await finished(await ask());
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ id: emitted[0]!.id, level: 'success' });
    expect(emitted[1]).not.toHaveProperty('needsYou');
  });

  it('goes on after one failed start', async () => {
    let tries = 0;
    await finished(await ask({ startPlanner: async () => ({ ok: (tries += 1) > 1 }) }));
    expect(tries).toBe(2);
    expect(calls.slice(-3)).toEqual(['unpause', 'pointers', 'markers']);
  });

  it.each([
    ['fails', async () => ({ success: false, error: 'no saved session' }), /no saved session/],
    ['does not get the message', async () => ({ success: true, messageDelivered: false }), /did not arrive/],
  ])('needs you when the resume %s', async (_name, resumeAgent, details) => {
    await finished(await ask({ startPlanner: async () => ({ ok: false, reason: 'no model' }), resumeAgent }));
    expect(emitted).toEqual([expect.objectContaining({ needsYou: true, details: expect.stringMatching(details) })]);
  });

  it('never resumes the work agent beside a planner that runs', async () => {
    await finished(await ask({ clearSessionPointers: async () => { throw new Error('disk full'); } }));
    expect(calls.some((call) => call.startsWith('resume'))).toBe(false);
    expect(emitted).toEqual([expect.objectContaining({ needsYou: true, details: 'disk full' })]);
  });
});

describe('the start of the planner through its route (PAN-8466)', () => {
  const stream = (...events: unknown[]) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  const start = (response: Response) => {
    const fetchImpl = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => response);
    return { fetchImpl, result: startPlannerThroughRoute('PAN-1', 'planning-auto-handoff', { origin: 'http://127.0.0.1:1', fetchImpl }) };
  };

  it('takes only the complete event for a start', async () => {
    const { fetchImpl, result } = start(stream({ type: 'started' }, { type: 'complete', sessionName: 'planning-pan-1' }));
    expect(await result).toEqual({ ok: true });
    expect(String(fetchImpl.mock.calls[0]![0])).toBe('http://127.0.0.1:1/api/issues/PAN-1/start-planning');
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).toEqual({ auto: true, autoStart: true, startedBy: 'planning-auto-handoff' });
    expect(await start(stream({ type: 'started' })).result).toEqual({ ok: false, reason: expect.stringMatching(/without an answer/) });
    expect(await start(stream({ type: 'started' }, { type: 'error', error: 'no stack' })).result).toEqual({ ok: false, reason: 'no stack' });
  });

  it('gives the reason of a refusal', async () => {
    expect(await start(Response.json({ error: 'work agent already running' }, { status: 409 })).result).toEqual({ ok: false, reason: 'work agent already running' });
    expect(await start(new Response('oops', { status: 500 })).result).toEqual({ ok: false, reason: 'the planner start answered HTTP 500' });
  });
});
