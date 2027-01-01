import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PipelineJournalEntry } from '../../cloister/pipeline-journal.js';
import {
  type EvictionDeps,
  type EvictionPane,
  evictIdleStackForBridgeNetwork,
  selectEvictionCandidates,
} from '../bridge-pool-eviction.js';
import type { DockerNetworkRow } from '../orphan-networks.js';
import type { ComposeContainer } from '../stack-reclaim-docker.js';

const OVERDECK = 'overdeck-feature-pan-6733';
const MYN = 'myn-feature-min-1209';
const NOW = Date.parse('2026-12-19T12:00:00.000Z');

function container(project: string, service: string, state = 'exited'): ComposeContainer {
  return { id: `${project}-${service}-id`, name: `${project}-${service}-1`, state, composeProject: project, composeService: service };
}

function network(project: string): DockerNetworkRow {
  return { name: `${project}_devnet`, composeProject: project, composeNetwork: 'devnet', inPool: true };
}

function pane(agentId: string, state: EvictionPane['state']): EvictionPane {
  return { agentId, state };
}

const workspaceOf = (issueId: string) => `/ws/feature-${issueId.toLowerCase()}`;
const projectOfWorkspace: Record<string, string> = {
  [workspaceOf('PAN-6733')]: OVERDECK,
  [workspaceOf('MIN-1209')]: MYN,
};

function baseSelectInput() {
  return {
    requesterIssueId: 'PAN-1',
    requesterProject: 'overdeck-feature-pan-1',
    containers: [container(OVERDECK, 'dev'), container(MYN, 'dev'), container(MYN, 'postgres')],
    networkRows: [network(OVERDECK), network(MYN), { name: 'bridge', composeProject: '', composeNetwork: '', inPool: true }],
    finishedAt: new Map([
      [`${OVERDECK}-dev-1`, Date.parse('2026-12-19T01:12:05.000Z')],
      [`${MYN}-dev-1`, Date.parse('2026-12-12T08:00:00.000Z')],
      [`${MYN}-postgres-1`, 0],
    ]),
    liveAgentPanes: [] as EvictionPane[],
    slotHolders: new Set<string>() as ReadonlySet<string>,
    nowMs: NOW,
    workspacePathForIssue: (issueId: string): string | null => workspaceOf(issueId),
    composeProjectFor: (path: string): string | null => projectOfWorkspace[path] ?? null,
    pathExists: () => true,
    isPinned: () => false,
    readJournal: (): PipelineJournalEntry[] | null => [],
  };
}

const projectsOf = (candidates: { composeProject: string }[]) => candidates.map((c) => c.composeProject);

describe('selectEvictionCandidates (PAN-6752)', () => {
  it('orders stopped stacks by the oldest newest FinishedAt first', () => {
    const candidates = selectEvictionCandidates(baseSelectInput());
    expect(projectsOf(candidates)).toEqual([MYN, OVERDECK]);
    expect(candidates[0]).toMatchObject({
      issueId: 'MIN-1209',
      workspacePath: workspaceOf('MIN-1209'),
      networks: [`${MYN}_devnet`],
      idleSinceMs: Date.parse('2026-12-12T08:00:00.000Z'),
    });
  });

  it('breaks an idle tie by project name', () => {
    const candidates = selectEvictionCandidates({ ...baseSelectInput(), finishedAt: new Map() });
    expect(projectsOf(candidates)).toEqual([MYN, OVERDECK]);
  });

  it('excludes a project with a running container', () => {
    const input = baseSelectInput();
    input.containers = [container(OVERDECK, 'dev'), container(MYN, 'dev', 'running'), container(MYN, 'postgres')];
    expect(projectsOf(selectEvictionCandidates(input))).toEqual([OVERDECK]);
  });

  it('skips a stack whose network another stack uses and takes the next one (PAN-8269)', () => {
    const input = baseSelectInput();
    input.networkRows = [
      { ...network(OVERDECK), inUseBy: ['overdeck-traefik'] },
      { ...network(MYN), inUseBy: ['overdeck-traefik', 'open-design-api-1'] },
    ];
    expect(projectsOf(selectEvictionCandidates(input))).toEqual([OVERDECK]);
  });

  it('excludes a pinned workspace', () => {
    const input = { ...baseSelectInput(), isPinned: (path: string) => path === workspaceOf('MIN-1209') };
    expect(projectsOf(selectEvictionCandidates(input))).toEqual([OVERDECK]);
  });

  it('excludes an issue whose workspace path is missing', () => {
    const input = { ...baseSelectInput(), pathExists: (path: string) => path !== workspaceOf('MIN-1209') };
    expect(projectsOf(selectEvictionCandidates(input))).toEqual([OVERDECK]);
    const unresolved = {
      ...baseSelectInput(),
      workspacePathForIssue: (issueId: string) => (issueId === 'MIN-1209' ? null : workspaceOf(issueId)),
    };
    expect(projectsOf(selectEvictionCandidates(unresolved))).toEqual([OVERDECK]);
  });

  it('excludes a project that is not its workspace\'s own compose project', () => {
    const input = {
      ...baseSelectInput(),
      composeProjectFor: (path: string) => (path === workspaceOf('MIN-1209') ? 'overdeck-gen-a' : projectOfWorkspace[path] ?? null),
    };
    expect(projectsOf(selectEvictionCandidates(input))).toEqual([OVERDECK]);
  });

  it.each(['working', 'blocked', 'unknown'] as const)('excludes an issue with a pane in state %s (PAN-8174)', (state) => {
    const live = { ...baseSelectInput(), liveAgentPanes: [pane('agent-min-1209', 'idle'), pane('agent-min-1209-review', state)] };
    expect(projectsOf(selectEvictionCandidates(live))).toEqual([OVERDECK]);
  });

  it('accepts an issue whose panes are all idle or done (PAN-8174)', () => {
    const quiet = { ...baseSelectInput(), liveAgentPanes: [pane('agent-min-1209', 'idle'), pane('agent-min-1209-review', 'done')] };
    expect(projectsOf(selectEvictionCandidates(quiet))).toEqual([MYN, OVERDECK]);
  });

  it('excludes a stack on a subnet of its own, because its network takes no place in the pool (PAN-8174)', () => {
    const input = { ...baseSelectInput(), networkRows: [network(OVERDECK), { ...network(MYN), inPool: false }] };
    expect(projectsOf(selectEvictionCandidates(input))).toEqual([OVERDECK]);
  });

  it('matches the issue token of a pane exactly', () => {

    const input = baseSelectInput();
    input.containers = [container('overdeck-feature-pan-1', 'dev'), container(MYN, 'dev')];
    input.networkRows = [network('overdeck-feature-pan-1'), network(MYN)];
    const near = {
      ...input,
      requesterIssueId: 'PAN-9',
      requesterProject: 'overdeck-feature-pan-9',
      liveAgentPanes: [pane('agent-pan-12', 'working')],
      composeProjectFor: (path: string) => (path === workspaceOf('PAN-1') ? 'overdeck-feature-pan-1' : projectOfWorkspace[path] ?? null),
    };
    expect(projectsOf(selectEvictionCandidates(near))).toContain('overdeck-feature-pan-1');
  });

  it('excludes the requester\'s own project and issue', () => {
    const own = { ...baseSelectInput(), requesterIssueId: 'MIN-1209', requesterProject: MYN };
    expect(projectsOf(selectEvictionCandidates(own))).toEqual([OVERDECK]);
    const sameIssue = { ...baseSelectInput(), requesterIssueId: 'min-1209', requesterProject: null };
    expect(projectsOf(selectEvictionCandidates(sameIssue))).toEqual([OVERDECK]);
  });

  it('excludes a swarm slot stack', () => {
    const slot = 'overdeck-feature-pan-6733-slot-2';
    const input = baseSelectInput();
    input.containers = [container(slot, 'dev')];
    input.networkRows = [network(slot)];
    expect(selectEvictionCandidates(input)).toEqual([]);
  });

  it('takes the stack of a Rally issue, and not its slot (PAN-6605)', () => {
    const rally = 'shop-feature-us100';
    const input = {
      ...baseSelectInput(),
      containers: [container(rally, 'dev'), container(`${rally}-slot-2`, 'dev')],
      networkRows: [network(rally), network(`${rally}-slot-2`)],
      finishedAt: new Map([[`${rally}-dev-1`, 1], [`${rally}-slot-2-dev-1`, 1]]),
      composeProjectFor: () => rally,
    };
    expect(selectEvictionCandidates(input)).toMatchObject([{ composeProject: rally, issueId: 'US100' }]);
  });

  it('excludes a project that owns no network', () => {
    const input = { ...baseSelectInput(), networkRows: [network(OVERDECK)] };
    expect(projectsOf(selectEvictionCandidates(input))).toEqual([OVERDECK]);
  });

  it('excludes an issue holding the merge slot or with an unreadable journal', () => {
    const merging = { ...baseSelectInput(), slotHolders: new Set(['MIN-1209']) };
    expect(projectsOf(selectEvictionCandidates(merging))).toEqual([OVERDECK]);
    const unreadable = {
      ...baseSelectInput(),
      readJournal: (path: string) => (path === workspaceOf('MIN-1209') ? null : []),
    };
    expect(projectsOf(selectEvictionCandidates(unreadable))).toEqual([OVERDECK]);
  });
});

describe('evictIdleStackForBridgeNetwork (PAN-6752)', () => {
  let state: { containers: ComposeContainer[] };

  function deps(overrides: Partial<EvictionDeps> = {}): Partial<EvictionDeps> {
    return {
      listContainers: vi.fn(async () => state.containers),
      listNetworkRows: vi.fn(async () => [network(OVERDECK), network(MYN)]),
      readFinishedAt: vi.fn(async () => new Map([
        [`${OVERDECK}-dev-1`, Date.parse('2026-12-19T01:12:05.000Z')],
        [`${MYN}-dev-1`, Date.parse('2026-12-12T08:00:00.000Z')],
      ])),
      listLiveAgentPanes: vi.fn(async () => []),
      readMergeSlotHolders: vi.fn(() => new Set<string>()),
      readJournal: vi.fn(() => []),
      workspacePathForIssue: vi.fn((issueId: string) => workspaceOf(issueId)),
      composeProjectFor: vi.fn((path: string) => projectOfWorkspace[path] ?? null),
      pathExists: vi.fn(() => true),
      isPinned: vi.fn(() => false),
      withLock: vi.fn(async <T>(_lockPath: string, fn: () => Promise<T>) => fn()) as EvictionDeps['withLock'],
      releaseNetworks: vi.fn(async (project: string) => ({ kind: 'released' as const, removed: [`${project}_devnet`], remaining: [] as [] })),
      appendEntry: vi.fn((_path: string, entry: Omit<PipelineJournalEntry, 'at'>) => ({ ...entry, at: '2026-12-19T12:00:00.000Z' })),
      emitActivity: vi.fn(),
      env: {},
      now: () => NOW,
      ...overrides,
    };
  }

  const requester = { requesterIssueId: 'PAN-1', requesterProject: 'overdeck-feature-pan-1' };

  beforeEach(() => {
    state = { containers: [container(OVERDECK, 'dev'), container(MYN, 'dev')] };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('returns disabled without calling any dep', async () => {
    const d = deps({ env: { OVERDECK_DISABLE_STACK_EVICTION: '1' } });
    expect(await evictIdleStackForBridgeNetwork(requester, d)).toEqual({ kind: 'none', reason: 'disabled' });
    for (const [name, dep] of Object.entries(d)) {
      if (vi.isMockFunction(dep)) expect(dep, name).not.toHaveBeenCalled();
    }
  });

  it('returns unreadable for a null agent pane inventory and removes nothing', async () => {
    const d = deps({ listLiveAgentPanes: vi.fn(async () => null) });
    const result = await evictIdleStackForBridgeNetwork(requester, d);
    expect(result).toMatchObject({ kind: 'none', reason: 'unreadable' });
    expect(d.releaseNetworks).not.toHaveBeenCalled();
  });

  it('returns unreadable when the network listing throws or FinishedAt is unreadable', async () => {
    const throwing = deps({ listNetworkRows: vi.fn(async () => { throw new Error('daemon down'); }) });
    expect(await evictIdleStackForBridgeNetwork(requester, throwing)).toMatchObject({ kind: 'none', reason: 'unreadable', detail: 'daemon down' });
    const noInspect = deps({ readFinishedAt: vi.fn(async () => null) });
    expect(await evictIdleStackForBridgeNetwork(requester, noInspect)).toMatchObject({ kind: 'none', reason: 'unreadable' });
    expect(noInspect.releaseNetworks).not.toHaveBeenCalled();
  });

  it('returns no-candidates when nothing is stopped', async () => {
    state.containers = [container(OVERDECK, 'dev', 'running'), container(MYN, 'dev', 'paused')];
    const d = deps();
    expect(await evictIdleStackForBridgeNetwork(requester, d)).toEqual({ kind: 'none', reason: 'no-candidates' });
    expect(d.releaseNetworks).not.toHaveBeenCalled();
  });

  it('evicts the most idle stack, journals it on the victim and emits a warn activity', async () => {
    const d = deps();
    const result = await evictIdleStackForBridgeNetwork(requester, d);

    expect(result).toMatchObject({
      kind: 'evicted',
      victim: { composeProject: MYN, issueId: 'MIN-1209' },
      networks: [`${MYN}_devnet`],
      networksRemaining: [],
      networksFreed: true,
    });
    expect(d.withLock).toHaveBeenCalledWith(`${workspaceOf('MIN-1209')}/.overdeck/stack-reclaim.lock`, expect.any(Function));
    expect(d.releaseNetworks).toHaveBeenCalledTimes(1);
    expect(d.releaseNetworks).toHaveBeenCalledWith(MYN, [`${MYN}_devnet`]);
    expect(d.appendEntry).toHaveBeenCalledWith(workspaceOf('MIN-1209'), expect.objectContaining({
      type: 'stack.evicted',
      issueId: 'MIN-1209',
      source: 'bridge-pool-eviction',
      data: expect.objectContaining({
        reason: 'bridge-pool-exhausted',
        composeProject: MYN,
        containers: [`${MYN}-dev-1`],
        networks: [`${MYN}_devnet`],
        networksRemaining: [],
        forIssue: 'PAN-1',
        idleSince: '2026-12-12T08:00:00.000Z',
      }),
    }));
    expect(d.emitActivity).toHaveBeenCalledWith(expect.objectContaining({
      source: 'cloister',
      level: 'warn',
      issueId: 'MIN-1209',
      message: 'stack-evicted: MIN-1209',
      details: expect.stringMatching(/Its volumes were kept\. It starts again when somebody needs it\.$/),
    }));
  });

  it('skips a busy first victim and evicts the second', async () => {
    const withLock = vi.fn(async <T>(lockPath: string, fn: () => Promise<T>) => {
      if (lockPath.startsWith(workspaceOf('MIN-1209'))) throw new Error('stack lock busy');
      return fn();
    }) as EvictionDeps['withLock'];
    const d = deps({ withLock });
    const result = await evictIdleStackForBridgeNetwork(requester, d);
    expect(result).toMatchObject({ kind: 'evicted', victim: { composeProject: OVERDECK } });
    expect(d.releaseNetworks).toHaveBeenCalledTimes(1);
    expect(d.releaseNetworks).toHaveBeenCalledWith(OVERDECK, [`${OVERDECK}_devnet`]);
  });

  it('skips a victim that is running again inside the lock and evicts the next candidate', async () => {
    const stopped = [container(OVERDECK, 'dev'), container(MYN, 'dev')];
    const listContainers = vi.fn()
      .mockResolvedValueOnce(stopped)
      .mockResolvedValueOnce([container(OVERDECK, 'dev'), container(MYN, 'dev', 'running')])
      .mockResolvedValueOnce([container(OVERDECK, 'dev'), container(MYN, 'dev', 'running')]);
    const d = deps({ listContainers });
    const result = await evictIdleStackForBridgeNetwork(requester, d);
    expect(result).toMatchObject({ kind: 'evicted', victim: { composeProject: OVERDECK } });
    expect(d.releaseNetworks).toHaveBeenCalledTimes(1);
    expect(d.releaseNetworks).toHaveBeenCalledWith(OVERDECK, [`${OVERDECK}_devnet`]);
  });

  it('removes nothing when the only victim is running again inside the lock', async () => {
    state.containers = [container(MYN, 'dev')];
    const listContainers = vi.fn()
      .mockResolvedValueOnce([container(MYN, 'dev')])
      .mockResolvedValueOnce([container(MYN, 'dev', 'running')]);
    const d = deps({ listContainers });
    const result = await evictIdleStackForBridgeNetwork(requester, d);
    expect(result).toMatchObject({ kind: 'none', reason: 'all-skipped', detail: expect.stringContaining('a container is running') });
    expect(d.releaseNetworks).not.toHaveBeenCalled();
  });

  it('skips a victim whose idle agent started to work before the lock', async () => {
    state.containers = [container(MYN, 'dev')];
    const listLiveAgentPanes = vi.fn()
      .mockResolvedValueOnce([pane('agent-min-1209', 'idle')])
      .mockResolvedValueOnce([pane('agent-min-1209', 'working')]);
    const d = deps({ listLiveAgentPanes });
    expect(await evictIdleStackForBridgeNetwork(requester, d)).toMatchObject({
      kind: 'none', reason: 'all-skipped', detail: expect.stringContaining('an agent is working'),
    });
    expect(d.releaseNetworks).not.toHaveBeenCalled();
    // The check in the lock asks the backend, not the short cache.
    expect(listLiveAgentPanes.mock.calls).toEqual([[], [{ fresh: true }]]);
  });

  it('reports a remaining network as not freed and tries no second candidate', async () => {
    const d = deps({ releaseNetworks: vi.fn(async () => ({ kind: 'incomplete' as const, removed: [], remaining: ['x_devnet'], error: 'network x_devnet remains' })) });
    const result = await evictIdleStackForBridgeNetwork(requester, d);
    expect(result).toMatchObject({ kind: 'evicted', networksFreed: false, networksRemaining: ['x_devnet'] });
    expect(d.releaseNetworks).toHaveBeenCalledTimes(1);
    expect(d.appendEntry).toHaveBeenCalledWith(workspaceOf('MIN-1209'), expect.objectContaining({
      type: 'stack.evicted',
      data: expect.objectContaining({ networksRemaining: ['x_devnet'] }),
    }));
  });

  it('returns down-failed and does not try the second candidate', async () => {
    const d = deps({ releaseNetworks: vi.fn(async () => ({ kind: 'kept' as const, error: 'compose exploded' })) });
    const result = await evictIdleStackForBridgeNetwork(requester, d);
    expect(result).toEqual({ kind: 'none', reason: 'down-failed', detail: `${MYN}: compose exploded` });
    expect(d.releaseNetworks).toHaveBeenCalledTimes(1);
    expect(d.appendEntry).not.toHaveBeenCalled();
  });

  it('reports a release that throws as down-failed and tries no second candidate', async () => {
    const d = deps({ releaseNetworks: vi.fn(async () => { throw new Error('daemon gone'); }) });
    expect(await evictIdleStackForBridgeNetwork(requester, d)).toEqual({ kind: 'none', reason: 'down-failed', detail: `${MYN}: daemon gone` });
    expect(d.releaseNetworks).toHaveBeenCalledTimes(1);
  });
});
