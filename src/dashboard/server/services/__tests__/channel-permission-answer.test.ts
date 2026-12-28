/** PAN-6602 WI-1: a channel permission answered by plain server code, without an HTTP request. */
import type { ChannelPermissionRequestSnapshot } from '@overdeck/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ steps: [] as string[], append: vi.fn(), deliver: vi.fn(), activity: vi.fn() }));

vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ append: mocks.append }) }));
vi.mock('../../../../lib/agents.js', () => ({ deliverAgentPermissionDecision: mocks.deliver }));
vi.mock('../../../../lib/activity-logger.js', () => ({ emitActivityEntry: mocks.activity }));

const { answerChannelPermission } = await import('../channel-permission-answer.js');

const REQUEST: ChannelPermissionRequestSnapshot = {
  requestId: 'perm-1', agentId: 'agent-pan-1', issueId: 'PAN-1', toolName: 'Bash', description: 'Run the tests',
  inputPreview: '{"command":"npm test"}', createdAt: new Date(Date.now() - 60_000).toISOString(),
};
const ALLOW = { agentId: 'agent-pan-1', requestId: 'perm-1', behavior: 'allow', confirmedSince: undefined } as const;
const lookups = (pending: ChannelPermissionRequestSnapshot | null) => ({
  getPendingRequest: async () => pending,
  getResolvedDecision: async () => null,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.steps = [];
  mocks.append.mockImplementation((event: { type: string }) => { mocks.steps.push(event.type); return 1; });
  mocks.deliver.mockImplementation(async () => { mocks.steps.push('delivered'); });
});

describe('answerChannelPermission', () => {
  it('appends both events, then delivers once', async () => {
    expect(await answerChannelPermission(lookups(REQUEST), ALLOW, 'Slack')).toEqual({ status: 200, body: { ok: true } });
    expect(mocks.steps).toEqual(['agent.permission_resolved', 'agent.waiting_cleared', 'delivered']);
    expect(mocks.append.mock.calls[0]![0]).toMatchObject({ payload: { requestId: 'perm-1', agentId: 'agent-pan-1', issueId: 'PAN-1', behavior: 'allow' } });
    expect(mocks.deliver).toHaveBeenCalledWith('agent-pan-1', 'perm-1', 'allow');
  });

  it('records the path the answer came through, and never the command', async () => {
    await answerChannelPermission(lookups(REQUEST), { ...ALLOW, behavior: 'deny' }, 'Slack');
    expect(mocks.activity).toHaveBeenCalledTimes(1);
    const [entry] = mocks.activity.mock.calls[0]!;
    expect(entry).toMatchObject({ id: 'permission-request:perm-1', level: 'warn', issueId: 'PAN-1' });
    expect((entry as { message: string }).message).toContain('denied through Slack');
    expect(JSON.stringify(entry)).not.toContain('npm test');
  });

  it('without a resolved decision a repeat is 404 and delivers nothing', async () => {
    expect(await answerChannelPermission(lookups(null), ALLOW, 'Slack')).toMatchObject({ status: 404 });
    expect(mocks.steps).toEqual([]);
    expect(mocks.activity).not.toHaveBeenCalled();
  });
});
