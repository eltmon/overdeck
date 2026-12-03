/**
 * Tests for GET /api/costs/compute (PAN-5841): estimated Fly compute cost from the compute event log.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpServerResponse as HttpServerResponseModule } from 'effect/unstable/http';

vi.mock('../../../../lib/costs/compute-cost.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/costs/compute-cost.js')>();
  return { ...actual, readComputeCostSnapshot: vi.fn() };
});

import { readComputeCostSnapshot, type ComputeCostSnapshot } from '../../../../lib/costs/compute-cost.js';
import { getCostsComputeHandler } from '../costs.js';
import { httpHandler } from '../http-handler.js';

type HttpServerResponse = HttpServerResponseModule.HttpServerResponse;

const mockSnapshot = vi.mocked(readComputeCostSnapshot);

async function runRoute(
  effect: Effect.Effect<HttpServerResponse, unknown, never>,
): Promise<{ status: number; body: unknown }> {
  const response = await Effect.runPromise(httpHandler(effect));
  const rawBody = response.body as { body: Uint8Array } | null;
  const text = rawBody?.body ? new TextDecoder().decode(rawBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

const SNAPSHOT: ComputeCostSnapshot = {
  estimate: true,
  generatedAt: '2026-12-03T00:00:00.000Z',
  pricing: {
    checkedOn: '2026-12-03',
    source: 'https://fly.io/docs/about/pricing/',
    baseRegion: 'iad',
    secondsPerMonth: 2_592_000,
    overridden: false,
    warnings: [],
  },
  machines: [],
  totals: { runningMachines: 0, hourlyRunningUsd: 0, costUsd: 0, monthToDateUsd: 0, unpricedMachines: 0 },
};

afterEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/costs/compute handler', () => {
  it('returns 200 with the compute cost snapshot', async () => {
    mockSnapshot.mockReturnValue(SNAPSHOT);

    const { status, body } = await runRoute(getCostsComputeHandler);

    expect(status).toBe(200);
    expect(body).toEqual(SNAPSHOT);
    expect(body).toMatchObject({ estimate: true, machines: [], pricing: { checkedOn: '2026-12-03' } });
  });

  it('returns 500 when the snapshot cannot be read', async () => {
    mockSnapshot.mockImplementation(() => {
      throw new Error('unreadable log');
    });

    const { status } = await runRoute(getCostsComputeHandler);

    expect(status).toBe(500);
  });
});
