/**
 * PAN-6497: importing routes/conversations.ts must never fire the
 * fire-and-forget conversation model backfill. That module-scope call ran
 * the real resolveSessionFile over every conversation row whenever a test
 * (or any other module) imported the route graph, leaving console.error
 * RPCs pending after the importing test's teardown — the Vitest worker
 * console RPC teardown flake. The backfill now starts only from
 * startConversationSweeps() at boot (conversation-sweeps.ts).
 */
import { describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  startConversationModelBackfill: vi.fn(),
  backfillConversationModels: vi.fn(async () => undefined),
}));

vi.mock('../../../../../src/lib/overdeck/conversation-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../src/lib/overdeck/conversation-runtime.js')>()),
  ...runtime,
}));

// Loading the route graph takes longer than the 5s test timeout, so this
// import must run at module scope, not inside a test.
await import('../../../../../src/dashboard/server/routes/conversations.js');

describe('routes/conversations.ts import', () => {
  it('does not start the conversation model backfill at import time', async () => {
    await vi.dynamicImportSettled();

    expect(runtime.startConversationModelBackfill).not.toHaveBeenCalled();
    expect(runtime.backfillConversationModels).not.toHaveBeenCalled();
  });
});
