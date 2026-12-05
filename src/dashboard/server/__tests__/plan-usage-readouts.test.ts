/**
 * PAN-6058 WI-14: every machine's plan usage, read on demand.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageSnapshot } from '@overdeck/contracts';
import type { MachineLink } from '../../../lib/anywhere/link-store.js';
import { tightestLimit } from '@overdeck/contracts';
import {
  buildPlanUsageMachines,
  PLAN_USAGE_PEER_TIMEOUT_MS,
  planUsageReadoutsRouteLayer,
  planUsageTightest,
  type PlanUsageReadoutDeps,
} from '../routes/plan-usage-readouts.js';

const service = vi.hoisted(() => ({ notePlanUsageInterest: vi.fn(), getPlanUsageSnapshot: vi.fn(() => null) }));
vi.mock('../services/plan-usage-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/plan-usage-service.js')>()),
  ...service,
}));

const SNAPSHOT: PlanUsageSnapshot = { generatedAt: '2026-12-05T12:00:00.000Z', refreshMinutes: 5, claudePolling: true, providers: [] };

function link(label: string, environmentId: string, over: Partial<MachineLink> = {}): MachineLink {
  return { id: `link-${label}`, environmentId, label, revokedAt: null, ...over } as MachineLink;
}

function deps(over: Partial<PlanUsageReadoutDeps> = {}): PlanUsageReadoutDeps {
  return {
    self: async () => ({ environmentId: 'env-self', label: 'desk' }),
    snapshot: () => SNAPSHOT,
    links: async () => [link('zeta', 'env-z'), link('alpha', 'env-a'), link('gone', 'env-g', { revokedAt: '2026-01-01' })],
    status: () => ({ state: 'online' }) as ReturnType<PlanUsageReadoutDeps['status']>,
    fetchPeer: vi.fn(async () => ({ status: 200, json: SNAPSHOT })),
    ...over,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('buildPlanUsageMachines', () => {
  it('lists this machine first, then non-revoked links by label, reading peers passively', async () => {
    const d = deps();
    const { machines } = await buildPlanUsageMachines(d);
    expect(machines.map((m) => [m.label, m.self, m.error])).toEqual([['desk', true, null], ['alpha', false, null], ['zeta', false, null]]);
    expect(machines[1]!.snapshot).toEqual(SNAPSHOT);
    expect(d.fetchPeer).toHaveBeenCalledWith('env-a', '/api/plan-usage?passive=1', expect.any(AbortSignal));
  });

  it('marks this machine loading before its first snapshot', async () => {
    const { machines } = await buildPlanUsageMachines(deps({ snapshot: () => null, links: async () => [] }));
    expect(machines).toEqual([{ environmentId: 'env-self', label: 'desk', self: true, state: 'self', snapshot: null, error: 'Plan usage is still loading' }]);
  });

  it('marks an offline link without reading it', async () => {
    const d = deps({ status: () => ({ state: 'offline' }) as ReturnType<PlanUsageReadoutDeps['status']> });
    const { machines } = await buildPlanUsageMachines(d);
    expect(machines[1]).toMatchObject({ snapshot: null, error: 'Offline', state: 'offline' });
    expect(d.fetchPeer).not.toHaveBeenCalled();
  });

  it('gives a 404 peer and an undecodable body explicit rows', async () => {
    const fetchPeer = vi.fn(async (environmentId: string) => (environmentId === 'env-a'
      ? { status: 404, json: null }
      : { status: 200, json: { providers: [{ id: 'claude' }] } }));
    const { machines } = await buildPlanUsageMachines(deps({ fetchPeer }));
    expect(machines[1]!.error).toBe('This machine runs an Overdeck without plan usage');
    expect(machines[2]!.error).toBe('This machine runs an older Overdeck; update it to see its usage here');
  });

  it('gives up on a peer after 2.5 s', async () => {
    const fetchPeer = vi.fn((_id: string, _path: string, _signal: AbortSignal) => new Promise<{ status: number; json: unknown }>(() => {}));
    const pending = buildPlanUsageMachines(deps({ fetchPeer, links: async () => [link('alpha', 'env-a')] }));
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_PEER_TIMEOUT_MS);
    const { machines } = await pending;
    expect(machines[1]).toMatchObject({ snapshot: null, error: 'Could not read this machine' });
    expect(fetchPeer.mock.calls[0]![2].aborted).toBe(true);
  });
});

describe('planUsageTightest (WI-15)', () => {
  it('answers nothing before the first snapshot', () => {
    expect(planUsageTightest(null)).toEqual({ generatedAt: null, tightest: null });
  });

  it('equals tightestLimit of the published snapshot', () => {
    const published: PlanUsageSnapshot = {
      ...SNAPSHOT,
      providers: [{
        id: 'codex', name: 'Codex', plan: null, planLong: null, manageUsageUrl: null, activeAccountKey: 'codex:native', preferredAccountKey: null,
        accounts: [{
          key: 'codex:native', provider: 'codex', label: 'Codex sign-in', email: null, isNative: true, plan: null, status: 'ok', error: null,
          stale: false, source: 'oauth', checkedAt: null, lastGoodAt: null, credits: null, breakdown: [], routingRank: null,
          resetCredits: null, needsSignIn: false,
          windows: [{ id: 'session', kind: 'session', label: '5-hour', shortLabel: '5h', usedPercent: 85, resetsAt: '2026-12-05T14:00:00.000Z', windowMinutes: 300, modelScope: null, limitReached: false }],
        }],
      }],
    };
    const answer = planUsageTightest(published);
    expect(answer.generatedAt).toBe(published.generatedAt);
    expect(answer.tightest).toEqual(tightestLimit(published));
    expect(answer.tightest).toMatchObject({ providerId: 'codex', usedPercent: 85 });
  });
});

describe('GET /api/plan-usage/tightest', () => {
  it('answers from the published snapshot and records no client interest', async () => {
    const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/plan-usage/tightest'));
    const response = await Effect.runPromise(Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(planUsageReadoutsRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ));
    const body = JSON.parse(new TextDecoder().decode((response.body as { body: Uint8Array }).body)) as unknown;
    expect(response.status).toBe(200);
    expect(body).toEqual({ generatedAt: null, tightest: null });
    expect(service.getPlanUsageSnapshot).toHaveBeenCalled();
    expect(service.notePlanUsageInterest).not.toHaveBeenCalled();
  });
});
