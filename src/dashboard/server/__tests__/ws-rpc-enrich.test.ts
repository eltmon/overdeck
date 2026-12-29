/**
 * PAN-7967: every expected failure of pan.enrichSessions is a typed PanRpcError.
 * A defect would leave the socket without its code and fail every open request.
 */
import { Cause, Effect, Exit, Option } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PanRpcError, WS_METHODS } from '@overdeck/contracts';
import { getConversationsConfig } from '../../../lib/config-yaml.js';
import { CostThresholdError } from '../../../lib/conversations/enrichment/index.js';
import { runDashboardDbJob } from '../services/dashboard-db-task.js';
import { enrichRpcHandlers } from '../ws-rpc-enrich.js';

vi.mock('../services/dashboard-db-task.js', () => ({ runDashboardDbJob: vi.fn() }));
vi.mock('../../../lib/config-yaml.js', async (importActual) => ({
  ...await importActual<typeof import('../../../lib/config-yaml.js')>(),
  getConversationsConfig: vi.fn(),
}));

type ConversationsConfigEffect = ReturnType<typeof getConversationsConfig>;

let events: Array<Record<string, unknown>>;

function runEnrich(input: { confirmed?: boolean } = {}) {
  const handlers = enrichRpcHandlers({
    appendAsync: (event) => Effect.sync(() => events.push(event)),
  });
  return Effect.runPromiseExit(handlers[WS_METHODS.enrichSessions]({ ids: [7], level: 1, ...input }));
}

/** The typed failure of an exit; a defect fails the test. */
function typedFailure(exit: Exit.Exit<unknown, unknown>): PanRpcError {
  if (!Exit.isFailure(exit)) throw new Error('expected a failure');
  expect(Cause.hasDies(exit.cause)).toBe(false);
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(error).toBeInstanceOf(PanRpcError);
  return error as PanRpcError;
}

beforeEach(() => {
  events = [];
  vi.mocked(runDashboardDbJob).mockReset();
  vi.mocked(getConversationsConfig).mockReturnValue(
    Effect.succeed({ enrichment: { maxParallel: 3 } }) as unknown as ConversationsConfigEffect,
  );
});

describe('pan.enrichSessions', () => {
  it('fails a cost refusal with the COST_THRESHOLD code', async () => {
    const refusal = new CostThresholdError(1.5, 1, 100);
    vi.mocked(runDashboardDbJob).mockRejectedValue(refusal);

    const error = typedFailure(await runEnrich());

    expect(error.code).toBe('COST_THRESHOLD:1.5:1:100');
    expect(error.message).toBe(refusal.message);
    expect(events).toEqual([]);
  });

  it('fails an unrelated job error with ENRICH_SESSIONS_FAILED and its message', async () => {
    vi.mocked(runDashboardDbJob).mockRejectedValue(new Error('database is locked'));

    const error = typedFailure(await runEnrich());

    expect(error.code).toBe('ENRICH_SESSIONS_FAILED');
    expect(error.message).toBe('database is locked');
    expect(events).toEqual([]);
  });

  it('fails a config read error with ENRICH_SESSIONS_FAILED', async () => {
    vi.mocked(getConversationsConfig).mockReturnValue(
      Effect.fail(new Error('bad config')) as unknown as ConversationsConfigEffect,
    );

    const error = typedFailure(await runEnrich());

    expect(error.code).toBe('ENRICH_SESSIONS_FAILED');
    expect(error.message).toBe('bad config');
    expect(runDashboardDbJob).not.toHaveBeenCalled();
  });

  it('runs a confirmed request and publishes progress and completion', async () => {
    vi.mocked(runDashboardDbJob).mockImplementation(async (_operation, _payload, onProgress) => {
      await onProgress?.({ session: { sessionId: 7, tier: 1, model: 'some-model', cost: 0.01, success: true } });
      return { enriched: 1, errors: 0, estimatedCost: 0.02, actualCost: 0.01, durationMs: 5 };
    });

    const exit = await runEnrich({ confirmed: true });

    expect(exit).toEqual(Exit.succeed({ processed: 1, totalCost: 0.01, failures: 0 }));
    expect(vi.mocked(runDashboardDbJob).mock.calls[0]?.[1]).toMatchObject({ force: true, maxParallel: 3 });
    expect(events.map((event) => event.type)).toEqual(['enrich.progress', 'enrich.complete']);
  });
});
