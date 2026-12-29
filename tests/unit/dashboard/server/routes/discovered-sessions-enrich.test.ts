/**
 * PAN-7967: the two enrich routes against the real dashboard DB job runner, with a
 * fake worker, so the CostThresholdError rebuilt from the worker's message is covered.
 */
import { EventEmitter } from 'node:events';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { Cause, Effect, Exit, Fiber, Layer, Stream } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../../src/lib/internal-token.js';
import { getOverdeckHome } from '../../../../../src/lib/paths.js';
import { discoveredSessionsRouteLayer } from '../../../../../src/dashboard/server/routes/discovered-sessions.js';
import { __testInternals } from '../../../../../src/dashboard/server/services/dashboard-db-task.js';
import { EventStoreService } from '../../../../../src/dashboard/server/services/domain-services.js';
import { eventually } from '../../../../helpers/eventually.js';

interface PostedJob {
  id: string;
  operation: string;
  payload: Record<string, unknown>;
}

interface PostedMessage extends Partial<PostedJob> {
  ack?: number;
  control?: string;
}

class FakeWorker extends EventEmitter {
  readonly posted: PostedMessage[] = [];
  readonly postMessage = vi.fn((message: PostedMessage) => {
    this.posted.push(message);
  });
  readonly terminate = vi.fn(async () => 0);
}

const spawned = vi.hoisted(() => ({ workers: [] as unknown[] }));

vi.mock('../../../../../src/lib/module-worker.js', async (importActual) => ({
  ...await importActual<typeof import('../../../../../src/lib/module-worker.js')>(),
  spawnModuleWorker: vi.fn(() => {
    const worker = new FakeWorker();
    spawned.workers.push(worker);
    return worker;
  }),
}));

const workers = () => spawned.workers as FakeWorker[];

/** The next job of an operation, on whichever lane's worker it was posted to. */
async function postedJob(operation: string): Promise<{ worker: FakeWorker; job: PostedJob }> {
  return eventually(() => {
    for (const worker of workers()) {
      const job = worker.posted.find((message) => message.operation === operation);
      if (job) return { worker, job: job as PostedJob };
    }
    throw new Error(`no ${operation} job posted`);
  });
}

let events: Array<Record<string, unknown>>;

function eventStoreLayer() {
  return Layer.succeed(EventStoreService, {
    append: () => Effect.succeed(1),
    appendAsync: (event: Record<string, unknown>) => Effect.sync(() => events.push(event)),
    readFrom: () => Effect.succeed([]),
    queryByType: () => Effect.succeed([]),
    getLatestSequence: Effect.succeed(0),
    streamEvents: Stream.empty,
  });
}

const eventsOfType = (type: string) => events.filter((event) => event.type === type);

function enrichRequest(path: string, body: Record<string, unknown>) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { [INTERNAL_TOKEN_HEADER]: 'test-token', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
  return Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(discoveredSessionsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
    ).pipe(Effect.provide(eventStoreLayer())),
  );
}

interface RouteCase {
  name: string;
  path: string;
  body: Record<string, unknown>;
  completions: number;
}

const routes: RouteCase[] = [
  { name: 'by id', path: '/api/discovered-sessions/7/enrich', body: {}, completions: 0 },
  { name: 'bulk', path: '/api/discovered-sessions/enrich', body: { sessionIds: [7] }, completions: 1 },
];

/** Run a request up to the point where its enrich job is open on the worker. */
async function openEnrichJob(route: RouteCase, extraBody: Record<string, unknown> = {}) {
  const fiber = Effect.runFork(enrichRequest(route.path, { ...route.body, ...extraBody }));
  if (route.name === 'by id') {
    const { worker, job } = await postedJob('getDiscoveredSessionById');
    worker.emit('message', { id: job.id, ok: true, result: { id: 7 } });
  }
  const enrich = await postedJob('enrichSessions');
  const response = async () => {
    const answered = await Effect.runPromise(Fiber.join(fiber));
    const responseBody = answered.body as { body?: Uint8Array } | null;
    const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
    return { status: answered.status, body: JSON.parse(text) as Record<string, unknown> };
  };
  return { ...enrich, fiber, response };
}

const jobResult = { enriched: 1, errors: 0, estimatedCost: 0.02, actualCost: 0.01, durationMs: 5 };
const costRefusal = { name: 'CostThresholdError', message: 'too expensive', estimatedCost: 1.5, threshold: 1, sessionCount: 100 };

beforeEach(() => {
  events = [];
  spawned.workers.length = 0;
  __testInternals.forceWorkerPath(true);
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  // The token file wins over env (PAN-4628); delete any file a sibling
  // test in this worker's shared OVERDECK_HOME left behind.
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  _resetInternalTokenCacheForTests();
});

afterEach(async () => {
  __testInternals.forceWorkerPath(false);
  await __testInternals.terminateWorkers();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  vi.restoreAllMocks();
});

describe.each(routes)('POST enrich ($name)', (route) => {
  it('answers 402 with the estimate when the worker refuses for cost', async () => {
    const { worker, job, response } = await openEnrichJob(route);
    worker.emit('message', { id: job.id, ok: false, error: costRefusal });

    expect(await response()).toEqual({
      status: 402,
      body: { error: 'Cost threshold exceeded', estimatedCost: 1.5, threshold: 1, sessionCount: 100 },
    });
    expect(eventsOfType('enrich.complete')).toEqual([]);
  });

  it('runs a confirmed request', async () => {
    const { worker, job, response } = await openEnrichJob(route, { confirmed: true });
    expect(job.payload.force).toBe(true);
    worker.emit('message', { id: job.id, ok: true, result: jobResult });

    expect(await response()).toEqual({ status: 200, body: jobResult });
    expect(eventsOfType('enrich.complete')).toHaveLength(route.completions);
  });

  it('publishes progress while the job runs', async () => {
    const { worker, job, response } = await openEnrichJob(route);
    worker.emit('message', {
      id: job.id,
      progress: { session: { sessionId: 7, tier: 2, model: 'some-model', cost: 0.01, success: true } },
      progressSeq: 1,
    });
    await eventually(() => expect(worker.posted).toContainEqual({ id: job.id, ack: 1 }));
    expect(eventsOfType('enrich.progress').map((event) => event.payload)).toEqual([
      { sessionId: 7, level: 2, model: 'some-model', cost: 0.01, success: true, error: undefined },
    ]);
    worker.emit('message', { id: job.id, ok: true, result: jobResult });

    expect((await response()).status).toBe(200);
  });

  it('answers 500 with the message of an unrelated failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { worker, job, response } = await openEnrichJob(route);
    worker.emit('message', { id: job.id, ok: false, error: { name: 'Error', message: 'database is locked' } });

    expect(await response()).toEqual({ status: 500, body: { error: 'database is locked' } });
    expect(eventsOfType('enrich.complete')).toEqual([]);
  });

  it('an interrupted request is not an answer', async () => {
    const { worker, job, fiber } = await openEnrichJob(route);

    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);

    worker.emit('message', { id: job.id, ok: true, result: jobResult });
    // The lane posts nothing back for a finished job; one macrotask lets the
    // resolved job promise run whatever still listens to it.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(eventsOfType('enrich.complete')).toEqual([]);
  });
});
