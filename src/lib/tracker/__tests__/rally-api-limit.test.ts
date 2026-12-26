/** PAN-7164: a Rally request had no time limit at all. */
import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { RALLY_REQUEST_LIMIT_MS, RallyRestApi } from '../rally-api.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('fails a query whose body never settles at the limit', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, statusText: 'OK', json: () => new Promise(() => {}) })));
  const query = Effect.runPromise(new RallyRestApi({ apiKey: 'k' }).query({ type: 'defect' }).pipe(Effect.flip));
  await vi.advanceTimersByTimeAsync(RALLY_REQUEST_LIMIT_MS);
  expect((await query).message).toContain('did not finish within');
});
