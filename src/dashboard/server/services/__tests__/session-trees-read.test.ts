/** PAN-821, PAN-7355: the trees of several projects share one read of the sessions and titles. */
import { expect, it, vi } from 'vitest';
import type { AgentSnapshot } from '@overdeck/contracts';

const listed = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../../../lib/tmux.js', async () => {
  const { Effect } = await import('effect');
  return { listSessionNames: () => Effect.sync(() => { listed.count += 1; return ['agent-pan-1', ' ']; }) };
});

import { readAllSessionTrees } from '../session-trees-read.js';

it('reads the shared parts once, in the order asked, with an empty tree for an unknown project', async () => {
  const titles = new Map([['PAN-1', 'One']]);
  const issueTitles = vi.fn(async () => titles);
  const agent = { id: 'agent-pan-1' } as AgentSnapshot;
  const contexts: unknown[] = [];
  const trees = await readAllSessionTrees(['a', 'gone', 'b'], [agent], {
    issueTitles,
    readTree: async (projectKey, context) => {
      contexts.push(await context());
      return projectKey === 'gone' ? null : { projectKey, features: [{ issueId: 'PAN-1', title: 'One', sessions: [] }] } as never;
    },
  });
  expect(trees.map(({ projectKey, features }) => [projectKey, features.length])).toEqual([['a', 1], ['gone', 0], ['b', 1]]);
  expect(issueTitles).toHaveBeenCalledTimes(1);
  expect(listed.count).toBe(1);
  expect(contexts[0]).toEqual({ tmuxSessionNames: new Set(['agent-pan-1']), issueTitles: titles, agentSnapshotsById: new Map([['agent-pan-1', agent]]) });
});

it('reads nothing for no projects', async () => {
  const issueTitles = vi.fn();
  expect(await readAllSessionTrees([], [], { issueTitles, readTree: vi.fn() })).toEqual([]);
  expect(issueTitles).not.toHaveBeenCalled();
});
