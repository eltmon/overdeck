/**
 * PAN-6441 FR-2: one deacon tick's shared reads. Each read happens once until
 * the patrol refreshes it, and an in-process spawn or kill (inventory cache
 * invalidation) drops the shared inventory so no routine reads one older than
 * a pane the patrol itself started or closed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usersHomeInUse } from '../../../helpers/users-home.js';

const mocks = vi.hoisted(() => ({
  listAgentStates: vi.fn(),
  liveAgentInventory: vi.fn(),
  listWorkspaces: vi.fn(),
}));

vi.mock('../../../../src/lib/agents.js', () => ({ listAgentStates: mocks.listAgentStates }));
vi.mock('../../../../src/lib/terminal-backends/inventory.js', () => ({ liveAgentInventory: mocks.liveAgentInventory }));
vi.mock('../../../../src/lib/workspaces/resolver.js', () => ({ listWorkspaces: mocks.listWorkspaces }));

const { createDeaconTickContext } = await import('../../../../src/lib/cloister/deacon-tick-context.js');
const { invalidateLiveAgentInventoryCache } = await import('../../../../src/lib/terminal-backends/inventory-cache.js');

const agents = [
  { id: 'agent-pan-1', role: 'work', status: 'running' },
  { id: 'agent-pan-1-review', role: 'review', status: 'running' },
  { id: 'agent-pan-2', role: 'work', status: 'stopped' },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listAgentStates.mockReturnValue(agents);
  mocks.liveAgentInventory.mockResolvedValue({ backend: 'tmux', panes: [] });
  mocks.listWorkspaces.mockReturnValue([{ issueId: 'PAN-1', path: '/w' }]);
});

describe('createDeaconTickContext (PAN-6441)', () => {
  it('reads each source once and filters states as listAgentStates(filter) does', async () => {
    const tick = createDeaconTickContext();

    expect(tick.getAgentStatesFiltered({ role: 'work', status: 'running' }).map((a) => a.id)).toEqual(['agent-pan-1']);
    expect(tick.getAgentStatesFiltered({ role: 'review' }).map((a) => a.id)).toEqual(['agent-pan-1-review']);
    expect(tick.getAgentStatesFiltered({ status: 'running' })).toHaveLength(2);
    await Promise.all([tick.getInventory(), tick.getInventory()]);
    tick.getWorkspaces();
    tick.getWorkspaces();

    expect(mocks.listAgentStates).toHaveBeenCalledTimes(1);
    expect(mocks.liveAgentInventory).toHaveBeenCalledTimes(1);
    expect(mocks.listWorkspaces).toHaveBeenCalledTimes(1);
  });

  it('refreshAgents() re-reads states and inventory, never workspaces', async () => {
    const tick = createDeaconTickContext();
    tick.getAgentStates();
    await tick.getInventory();
    tick.getWorkspaces();

    tick.refreshAgents();
    tick.getAgentStates();
    await tick.getInventory();
    tick.getWorkspaces();

    expect(mocks.listAgentStates).toHaveBeenCalledTimes(2);
    expect(mocks.liveAgentInventory).toHaveBeenCalledTimes(2);
    expect(mocks.listWorkspaces).toHaveBeenCalledTimes(1);
  });

  it('drops the shared inventory after an in-process spawn or kill', async () => {
    const tick = createDeaconTickContext();
    await tick.getInventory();
    invalidateLiveAgentInventoryCache();
    await tick.getInventory();

    expect(mocks.liveAgentInventory).toHaveBeenCalledTimes(2);
  });

  it('keeps no failed workspace listing, so the next routine asks again', () => {
    mocks.listWorkspaces.mockImplementationOnce(() => { throw new Error('config unreadable'); });
    const tick = createDeaconTickContext();

    expect(() => tick.getWorkspaces()).toThrow('config unreadable');
    expect(tick.getWorkspaces()).toEqual([{ issueId: 'PAN-1', path: '/w' }]);
  });
});

it("lists no workspace of another dashboard's issue, and logs the reason once (PAN-7850)", () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const scratch = { issueId: null, path: '/scratch' };
  mocks.listWorkspaces.mockReturnValue([{ issueId: 'TICK-1', path: '/w1' }, { issueId: 'TICK-2', path: '/w2' }, scratch]);
  const restore = usersHomeInUse();
  try {
    expect(createDeaconTickContext().getWorkspaces()).toEqual([scratch]);
    expect(createDeaconTickContext().getWorkspaces()).toEqual([scratch]);
    expect(log.mock.calls.filter(([line]) => String(line).includes('only looks at TICK-'))).toHaveLength(1);
  } finally {
    restore();
    log.mockRestore();
  }
  expect(createDeaconTickContext().getWorkspaces()).toHaveLength(3);
});
