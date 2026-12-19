/**
 * PAN-5983: a start claim never outlives its request or its spawned `pan start`.
 *
 * The Effect HTTP server interrupts a request fiber when the client gives up
 * (fetch's 300 s headers timeout during a slow remote start). The route's
 * release sat after a `yield*`, so it never ran and every later start was
 * refused as AGENT_START_IN_FLIGHT until the dashboard restarted.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Effect, Fiber } from 'effect';

import {
  claimAgentStart,
  claimAgentStartLease,
  releaseAgentStart,
  resetAgentStartsInFlight,
} from '../agents/spawn-helpers.js';

const AGENT = 'agent-pan-5983';

function deferredPromise<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Is the claim free? Takes it when free, so release it again. */
function claimIsFree(): boolean {
  if (!claimAgentStart(AGENT)) return false;
  releaseAgentStart(AGENT);
  return true;
}

/** The route's shape: take the lease, run, and end it from Effect.onExit. */
function routeLike(body: (lease: NonNullable<ReturnType<typeof claimAgentStartLease>>) => Effect.Effect<string>) {
  let lease: ReturnType<typeof claimAgentStartLease> = null;
  return Effect.gen(function* () {
    lease = claimAgentStartLease(AGENT);
    if (!lease) return 'in-flight';
    return yield* body(lease);
  }).pipe(Effect.onExit(() => Effect.sync(() => lease?.end())));
}

afterEach(() => {
  resetAgentStartsInFlight();
});

describe('AgentStartLease', () => {
  it('refuses a second lease while the first is held', () => {
    expect(claimAgentStartLease(AGENT)).not.toBeNull();
    expect(claimAgentStartLease(AGENT)).toBeNull();
  });

  it('releases when the request ends without handing the claim off', async () => {
    await Effect.runPromise(routeLike(() => Effect.succeed('refused before spawn')));
    expect(claimIsFree()).toBe(true);
  });

  it('releases when the request is interrupted before it spawns', async () => {
    const fiber = Effect.runFork(routeLike(() => Effect.never));
    await Effect.runPromise(Effect.yieldNow);
    expect(claimIsFree()).toBe(false);

    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(claimIsFree()).toBe(true);
  });

  it('keeps the claim through an interrupted request until the spawned child exits, then releases it', async () => {
    const child = deferredPromise<string>();
    const fiber = Effect.runFork(routeLike((lease) => Effect.promise(() => lease.releaseWhenSettled(child.promise))));
    await Effect.runPromise(Effect.yieldNow);

    // The client gave up: the request fiber is interrupted while `pan start` runs.
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(claimIsFree()).toBe(false);

    // The remote start fails and the child exits non-zero.
    child.reject(new Error('pan start exited with code 1'));
    await child.promise.catch(() => undefined);

    expect(claimIsFree()).toBe(true);
  });

  it('releases with the child on an ordinary completed request', async () => {
    const result = await Effect.runPromise(routeLike((lease) => Effect.promise(() => lease.releaseWhenSettled(Promise.resolve('activity-1')))));
    expect(result).toBe('activity-1');
    expect(claimIsFree()).toBe(true);
  });

  it('leaves the claim to the container-wait job once it retains it', async () => {
    await Effect.runPromise(routeLike((lease) => Effect.sync(() => {
      lease.retainInBackground();
      return 'starting containers';
    })));
    expect(claimIsFree()).toBe(false);
  });
});
