/** PAN-7978: every work start through POST /api/agents leaves a record of how it went. */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DerivedIssueState } from '@overdeck/contracts';
import { eventually } from '../../../../../tests/helpers/eventually.js';

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  internal: false,
  listeners: new Set<(event: unknown) => void>(),
}));
vi.mock('../agents/spawn-issue.js', () => ({ spawnIssueAgentForRoute: mocks.run }));
vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-auth.js')>()),
  rejectUnsafeDashboardMutationRequest: () => null,
}));
vi.mock('../agents/shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/shared.js')>()),
  isInternalAgentRequest: async () => mocks.internal,
}));
vi.mock('../../event-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store.js')>()),
  getEventStore: () => ({
    queryByTypesSince: () => [],
    subscribe: (listener: (event: unknown) => void) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); },
  }),
}));

import { postAgentsRoute } from '../agents/spawn.js';
import { claimAgentStart, releaseAgentStart, resetAgentStartsInFlight } from '../agents/spawn-helpers.js';
import { jsonResponse } from '../../http-helpers.js';
import { ReadModelService } from '../../read-model.js';
import { EventStoreService } from '../../services/domain-services.js';
import { IssueLifecycle } from '../../services/issue-lifecycle.js';
import { addIssueStart, startIssueStarts } from '../../services/issue-start.js';

describe('POST /api/agents records the start', () => {
  let events: Array<{ type: string; timestamp: string; payload: Record<string, unknown> }>;
  const phases = () => events.map(({ payload }) => payload['phase']);

  function post(body: Record<string, unknown> = { issueId: 'pan-7' }, signal?: AbortSignal) {
    const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/agents', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    const append = (event: Record<string, unknown>) => Effect.sync(() => {
      events.push(event as never);
      for (const listener of mocks.listeners) listener({ sequence: events.length, ...event });
      return events.length;
    });
    return Effect.runPromise(Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(postAgentsRoute), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)).pipe(
        Effect.provide(Layer.mergeAll(
          Layer.succeed(EventStoreService, { append, appendAsync: append } as never),
          Layer.succeed(IssueLifecycle, {} as never),
          Layer.succeed(ReadModelService, {} as never),
        )),
      ),
    ) as Effect.Effect<{ status: number }>, { signal });
  }
  const answers = (body: Record<string, unknown>, status = 200) => mocks.run.mockReturnValue(Effect.sync(() => jsonResponse(body, { status })));

  beforeEach(() => { events = []; mocks.run.mockReset(); mocks.internal = false; resetAgentStartsInFlight(); });
  afterEach(() => { mocks.listeners.clear(); resetAgentStartsInFlight(); });

  it('as accepted before it runs and as ended when it worked', async () => {
    mocks.run.mockReturnValue(Effect.sync(() => { expect(phases()).toEqual(['accepted']); return jsonResponse({ success: true }); }));
    expect((await post()).status).toBe(200);
    expect(events.map(({ type, payload }) => [type, payload])).toEqual([
      ['issue.start', { issueId: 'PAN-7', step: 'work', phase: 'accepted' }],
      ['issue.start', { issueId: 'PAN-7', step: 'work', phase: 'ended' }],
    ]);
  });

  it('as failed with the text of the answer, and the derived state of the issue says so', async () => {
    const stop = startIssueStarts(() => {});
    answers({ error: 'No workspace xBRIEF found for PAN-7.' }, 422);
    expect((await post()).status).toBe(422);
    const state = addIssueStart(new Map<string, DerivedIssueState>([['PAN-7', { issueId: 'PAN-7', state: 'backlog' }]])).get('PAN-7')!;
    stop();
    expect(state.start).toEqual({ phase: 'failed', step: 'work', at: events[1]!.timestamp, reason: 'No workspace xBRIEF found for PAN-7.' });
  });

  it('as failed when something breaks', async () => {
    mocks.run.mockReturnValue(Effect.die(new Error('disk full')));
    expect((await post()).status).toBe(500);
    expect(events.at(-1)!.payload).toMatchObject({ phase: 'failed', reason: 'disk full' });
  });

  it('as ended, not failed, when the answer asks the person something (409)', async () => {
    answers({ error: 'Guardrail acknowledgement required', requiresAcknowledgement: true }, 409);
    await post();
    expect(phases()).toEqual(['accepted', 'ended']);
  });

  it('without an end while another start of the issue still runs, and with one when that is over', async () => {
    claimAgentStart('agent-pan-7');
    answers({ error: 'already starting', code: 'AGENT_START_IN_FLIGHT' }, 409);
    await post();
    expect(phases()).toEqual(['accepted']);
    releaseAgentStart('agent-pan-7');
    expect(phases()).toEqual(['accepted', 'ended']);
  });

  it('without an end while the containers start: the background job records it', async () => {
    answers({ success: true, startingContainers: true });
    await post();
    expect(phases()).toEqual(['accepted']);
  });

  it('to its end when the browser leaves meanwhile', async () => {
    const browser = new AbortController();
    let finish: () => void = () => {};
    const ran = vi.fn();
    mocks.run.mockReturnValue(Effect.promise(() => new Promise<void>((resolve) => { finish = resolve; })).pipe(
      Effect.map(() => { ran(); return jsonResponse({ success: true }); }),
    ));
    const gone = post({ issueId: 'PAN-7' }, browser.signal).catch(() => 'gone');
    await eventually(() => expect(phases()).toEqual(['accepted']));
    await eventually(() => expect(mocks.run).toHaveBeenCalledOnce());
    browser.abort();
    finish();
    await gone;
    await eventually(() => expect(phases()).toEqual(['accepted', 'ended']));
    expect(ran).toHaveBeenCalledOnce();
  });

  it('not for Overdeck itself, and not without a valid issue', async () => {
    answers({ error: 'no' }, 422);
    await post({ issueId: '484' });
    await post({});
    mocks.internal = true;
    await post({ issueId: 'PAN-7' });
    expect(mocks.run).toHaveBeenCalledTimes(3);
    expect(events).toEqual([]);
  });
});
