/** PAN-7177: a page's read of every issue's cost gets the changed issues alone; everybody else gets the answer as before. */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ issues: [] as Array<Record<string, unknown>> }));
vi.mock('../../services/dashboard-poll-snapshots.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // As the database worker does: new objects on every read.
  getCostsByIssueSnapshot: async () => ({ status: 'live', eventCount: state.issues.length, issues: structuredClone(state.issues) }),
}));
const costs = await import('../costs.js');

const HEADER = 'x-overdeck-list-mark';
async function read(mark?: string) {
  const request = HttpServerRequest.fromWeb(new Request('http://127.0.0.1:3011/api/costs/by-issue', {
    headers: { origin: 'http://localhost:3011', ...(mark ? { [HEADER]: mark } : {}) },
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(costs.default),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  ))) as unknown as { headers: Record<string, string>; body: { body: Uint8Array } };
  return { mark: response.headers[HEADER] ?? null, body: JSON.parse(new TextDecoder().decode(response.body.body)) as unknown };
}
const cost = (issueId: string, totalCost: number) => ({ issueId, totalCost, byModel: { m: { cost: totalCost, tokens: 1 } } });
const whole = () => ({ status: 'live', eventCount: state.issues.length, issues: state.issues });

describe('GET /api/costs/by-issue with a mark', () => {
  beforeEach(() => { state.issues = [cost('PAN-1', 3), cost('PAN-2', 2), cost('PAN-3', 1)]; });

  it('answers a page with every issue, then with the ones that changed', async () => {
    const first = await read('new');
    expect(first.body).toEqual(whole());
    expect((await read(first.mark!)).body).toEqual({ changed: [] });
    state.issues[1] = cost('PAN-2', 2.5);
    expect((await read(first.mark!)).body).toEqual({ changed: [cost('PAN-2', 2.5)] });
  });

  it('names the new order when an issue moves up', async () => {
    const { mark } = await read('new');
    state.issues = [cost('PAN-3', 9), cost('PAN-1', 3), cost('PAN-2', 2)];
    expect((await read(mark!)).body).toEqual({ changed: [cost('PAN-3', 9)], order: ['PAN-3', 'PAN-1', 'PAN-2'] });
  });

  it('answers a client without the header as before', async () => {
    expect(await read()).toEqual({ mark: null, body: whole() });
  });
});
