/** PAN-8472: `pan parked add` and `remove` go through the dashboard, and an agent names itself. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const callDashboard = vi.hoisted(() => vi.fn());
vi.mock('../dashboard-call.js', () => ({
  callDashboard,
  errorText: async (response: Response) => ((await response.json()) as { error: string }).error,
  isDashboardUnreachable: () => false,
}));

import { createParkedCommand } from '../parked.js';

const run = (...args: string[]) => createParkedCommand().parseAsync(args, { from: 'user' });

beforeEach(() => {
  callDashboard.mockReset().mockImplementation(async () => new Response(JSON.stringify({ status: 'ok' })));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('pan parked add and remove', () => {
  it('names the agent of OVERDECK_AGENT_ID', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'conv-flywheel');

    await run('add', 'pan-1', '--reason', 'the operator picks');
    await run('remove', 'pan-1');

    expect(callDashboard.mock.calls.map(([path, init]) => [path, init.body])).toEqual([
      ['/api/backlog/sequence/labels', { issueId: 'PAN-1', parked: true, reason: 'the operator picks', agentId: 'conv-flywheel' }],
      ['/api/backlog/sequence/labels', { issueId: 'PAN-1', parked: false, agentId: 'conv-flywheel' }],
    ]);
  });

  it('names no agent without the variable, so the dashboard takes the caller for a person', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', '');

    await run('remove', 'PAN-1');

    expect(callDashboard.mock.calls[0]![1].body).toEqual({ issueId: 'PAN-1', parked: false });
  });

  it('prints the refusal of the dashboard and fails', async () => {
    callDashboard.mockImplementation(async () => new Response(JSON.stringify({ error: 'PAN-1 stays parked: a person parked it' }), { status: 409 }));

    await run('remove', 'PAN-1');

    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('a person parked it'));
    expect(process.exitCode).toBe(1);
  });
});
