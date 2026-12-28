/**
 * POST /api/agents/:id/permissions/:requestId/respond: the statuses and bodies of the route, which
 * must not change now that its wiring lives in `channel-permission-answer.ts` (PAN-6602 WI-1).
 */
import type { ChannelPermissionRequestSnapshot, ResolvedChannelPermissionDecision } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ append: vi.fn(), deliver: vi.fn(), activity: vi.fn() }));

vi.mock('../../event-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store.js')>()),
  getEventStore: () => ({ append: mocks.append }),
}));
vi.mock('../../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents.js')>()),
  deliverAgentPermissionDecision: mocks.deliver,
}));
vi.mock('../../../../lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/activity-logger.js')>()),
  emitActivityEntry: mocks.activity,
}));

import { ReadModelService } from '../../read-model.js';
import { EventStoreService } from '../../services/domain-services.js';
import { postAgentPermissionResponseRoute } from '../agents/permissions.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

let pending: ChannelPermissionRequestSnapshot | null;
let resolved: ResolvedChannelPermissionDecision | null;

function request(minutesAgo: number): ChannelPermissionRequestSnapshot {
  return {
    requestId: 'perm-1', agentId: 'agent-pan-1', issueId: 'PAN-1', toolName: 'Bash', description: 'Run the tests',
    inputPreview: '{"command":"npm test"}', createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(), // wall-clock-ok: a time in the past, no wait
  };
}

async function respond(body: unknown, agentId = 'agent-pan-1'): Promise<{ status: number; body: unknown }> {
  const web = HttpServerRequest.fromWeb(new Request(`http://localhost/api/agents/${agentId}/permissions/perm-1/respond`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://overdeck.example' }, body: JSON.stringify(body),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(postAgentPermissionResponseRoute), (app) => app.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, web),
    Effect.provideService(ReadModelService, {
      getChannelPermissionRequest: () => Effect.succeed(pending),
      getResolvedChannelPermissionDecision: () => Effect.succeed(resolved),
    } as never),
    Effect.provideService(EventStoreService, { append: (event: unknown) => Effect.sync(() => mocks.append(event)) } as never),
  ))) as Effect.Effect<{ status: number; body: { body?: Uint8Array } }>);
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(response.body.body)) as unknown };
}

beforeEach(() => {
  process.env.OVERDECK_TRUSTED_ORIGINS = 'https://overdeck.example';
  _resetTrustedOriginsForTests();
  vi.clearAllMocks();
  mocks.append.mockReturnValue(1);
  mocks.deliver.mockResolvedValue(undefined);
  pending = request(1);
  resolved = null;
});

afterAll(() => {
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  _resetTrustedOriginsForTests();
});

describe('POST /api/agents/:id/permissions/:requestId/respond', () => {
  it('stores, delivers and records a first answer', async () => {
    expect(await respond({ behavior: 'allow' })).toEqual({ status: 200, body: { ok: true } });
    expect(mocks.append.mock.calls.map(([event]) => (event as { type: string }).type)).toEqual(['agent.permission_resolved', 'agent.waiting_cleared']);
    expect(mocks.deliver.mock.calls).toEqual([['agent-pan-1', 'perm-1', 'allow']]);
    expect(mocks.activity).toHaveBeenCalledTimes(1);
    expect(mocks.activity.mock.calls[0]![0]).toMatchObject({ id: 'permission-request:perm-1', level: 'success', issueId: 'PAN-1' });
  });

  it('delivers a repeat of the same answer again, and refuses the opposite one', async () => {
    pending = null;
    resolved = { requestId: 'perm-1', agentId: 'agent-pan-1', issueId: 'PAN-1', behavior: 'allow' };
    expect(await respond({ behavior: 'allow' })).toEqual({ status: 200, body: { ok: true, duplicate: true } });
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(mocks.append).not.toHaveBeenCalled();
    expect(await respond({ behavior: 'deny' })).toEqual({ status: 409, body: { ok: false, error: 'permission request perm-1 was already allow' } });
  });

  it('refuses a late allow until the body repeats its start time', async () => {
    pending = request(180);
    const late = await respond({ behavior: 'allow' });
    expect(late).toMatchObject({ status: 409, body: { ok: false, code: 'late-approval-unconfirmed', since: pending.createdAt } });
    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(await respond({ behavior: 'allow', confirmedSince: pending.createdAt })).toEqual({ status: 200, body: { ok: true } });
  });

  it('refuses another agent, an unknown request and a bad behavior', async () => {
    expect(await respond({ behavior: 'allow' }, 'agent-pan-2')).toEqual({ status: 409, body: { ok: false, error: 'permission request perm-1 belongs to agent-pan-1' } });
    pending = null;
    expect(await respond({ behavior: 'allow' })).toEqual({ status: 404, body: { ok: false, error: 'permission request perm-1 not found' } });
    expect(await respond({ behavior: 'maybe' })).toEqual({ status: 400, body: { ok: false, error: 'behavior must be allow or deny' } });
    expect(mocks.deliver).not.toHaveBeenCalled();
  });
});
