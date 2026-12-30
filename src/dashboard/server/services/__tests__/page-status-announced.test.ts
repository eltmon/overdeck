/** PAN-7355: an announced answer changes when a page would show it differently, and never for a part that moves by itself. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const now = vi.hoisted(() => ({ answers: {} as Record<string, unknown> }));
const answer = (name: string) => structuredClone(now.answers[name]);
vi.mock('../system-health-service.js', () => ({ getAcceptedSystemHealthSnapshot: async () => answer('systemHealth') }));
vi.mock('../../routes/machines.js', () => ({ buildMachinesResponse: async () => answer('machines') }));
vi.mock('../github-app-check-service.js', () => ({ gitHubAppCheckSnapshot: () => answer('githubApp') }));
vi.mock('../conversation-search-status.js', () => ({ getConversationSearchStatus: async () => answer('conversationSearch') }));
vi.mock('../../routes/merge-train.js', async () => ({
  getMergeTrainGenerationsPayload: async () => answer('mergeTrain'),
  mergeTrainMembersView: (await vi.importActual<typeof import('../../routes/merge-train.js')>('../../routes/merge-train.js')).mergeTrainMembersView,
}));

vi.mock('../../../../lib/overdeck/issue-reads.js', () => ({
  readResourceAllocatedIssues: async (withScan: boolean, withKept: boolean) => {
    const { issues, scan } = answer('deckProjects') as { issues: unknown; scan: unknown };
    return withScan && withKept ? { issues, scan } : issues;
  },
}));
vi.mock('../../routes/misc/meta.js', () => ({ registeredProjectRows: () => (answer('deckProjects') as { registered: unknown }).registered }));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listProjectsSync: () => [{ key: 'overdeck', config: { name: 'Overdeck', path: '/o' } }, { key: 'myn', config: { path: '/m' } }],
}));
vi.mock('../agent-snapshots-access.js', () => ({ readAgentWaitFacts: () => ({ agents: ['agent'], permissions: [] }) }));
const allSessionTrees = vi.hoisted(() => vi.fn());
vi.mock('../../routes/projects.js', () => ({ allSessionTrees }));
vi.mock('../../routes/flywheel.js', () => ({ serverFlywheelStatusDeps: () => ({}) }));
vi.mock('../../../../lib/flywheel/derive-status.js', () => ({ deriveFlywheelStatus: async () => answer('flywheelStatus') }));
vi.mock('../resource-discovery.js', () => ({ getCachedResourceAllocatedIssues: async () => (answer('workspaceStacks') as { issues: unknown }).issues }));
vi.mock('../project-freshness.js', () => ({ readProjectFreshness: async () => answer('projectFreshness') }));
const readWorkspaceStackHealth = vi.hoisted(() => vi.fn());
vi.mock('../../routes/workspaces/workspace-data.js', () => ({ readWorkspaceStackHealth }));

import { announcedSources } from '../page-status-announced.js';

type Source = keyof typeof announcedSources;
type Edit = (answer: any) => void;

const reason = (over: object = {}) => ({ code: 'host.memory.soft', domain: 'host', severity: 'warning', message: '20 GB left', observed: 20, ...over });
const inotify = (observed: number) => reason({ code: 'host.linux.inotify_watches.warning', observed });

/** The steps in which the age of a fact counts as changed (PAN-7680). */
const STEP = 5 * 60_000;

const ANSWERS: Record<string, () => object> = {
  systemHealth: () => ({
    version: 2, state: 'warning', updatedAt: 't1', nextPollMs: 15_000,
    host: { state: 'warning', reasons: [reason(), inotify(81.2)], metrics: { cpuPercent: 10, availableMemoryBytes: 5 } },
    admission: { state: 'open', availableMemoryBytes: 5, admittedWorkAgentCount: 3, reasons: [] },
    agents: [{ id: 'agent-a', memoryBytes: 1, reasons: [reason({ code: 'agent.stuck', domain: 'agent' })] }, { id: 'agent-b', memoryBytes: 2, reasons: [] }],
    services: [{ id: 'relay', status: 'running', reasons: [] }],
    topConsumers: [{ id: 'agent-a', memoryBytes: 1 }],
  }),
  machines: () => ({
    self: { label: 'desk', shareConversations: true, load: { cpu: 1 }, tags: [] },
    links: [{ id: 'l1', label: 'laptop', state: 'online', hidden: false, lastHeartbeatAt: 't1', load: { cpu: 1 }, routes: [{ url: 'u', status: 'up' }] }],
    inbound: [{ tokenId: 'i1', label: 'laptop', lastUsedAt: 't1' }],
  }),
  githubApp: () => ({ check: { slug: 'app', checkedAt: 't1', error: null }, missingSince: null }),
  conversationSearch: () => ({ enabled: true, available: true, chunkCount: 5, health: { lastErrorAt: null, lastErrorReason: null, lastSuccessAt: 't1', lastEmbedSuccessAt: 't1', watcher: null } }),
  deckProjects: () => ({
    issues: [{ issueId: 'PAN-1', title: 'One', stateLabel: 'In Progress' }],
    scan: { complete: true, projects: { overdeck: { state: 'ready', scannedAt: 't1' } } },
    registered: [{ key: 'overdeck', name: 'Overdeck' }],
  }),
  sessionTrees: () => [{ projectKey: 'Overdeck', features: [{ issueId: 'PAN-1', title: 'One', sessions: [
    { sessionId: 'agent-pan-1', startedAt: 't1', duration: 100, presence: 'active' },
    { sessionId: 'agent-pan-1-plan', startedAt: 'made up 1', duration: null, presence: 'ended' },
    { sessionId: 'agent-pan-1-ship', startedAt: 'made up 1', duration: 0, presence: 'idle' },
  ] }] }],
  flywheelStatus: () => ({ generatedAt: 't1', run: 'running', lastTick: { at: 't1' }, previousRun: null, inFlight: [{ issueId: 'PAN-1', cost: 1, stage: 'work', stageSince: 't1' }] }),
  workspaceStacks: () => ({
    issues: [{ issueId: 'PAN-1', resourceDetails: { dockerContainerCount: 2 } }, { issueId: 'PAN-12', resourceDetails: { dockerContainerCount: 1 } }, { issueId: 'PAN-3', resourceDetails: { dockerContainerCount: 0 } }],
    workspaces: {
      'PAN-1': { exists: true, stackHealth: { healthy: false, reasons: ['overdeck-feature-pan-1-db-1 stuck Created for 61s'], lastObserved: 't1' } },
      'PAN-12': { exists: true, stackHealth: { healthy: true, reasons: [], lastObserved: 't1' } },
    },
    containers: [
      { id: '1', name: 'overdeck-feature-pan-1-server-1', status: 'Up 5 minutes (healthy)' },
      { id: '2', name: 'overdeck-feature-pan-1-db-1', status: 'Created' },
      { id: '3', name: 'overdeck-feature-pan-12-server-1', status: 'Up 5 minutes' },
    ],
  }),
  projectFreshness: () => ({ asOf: 10 * STEP, projects: [{ key: 'overdeck', repositories: ['o/r'], gap: null, plan: null, facts: { issues: { at: 9 * STEP + 1, failure: null }, main: { at: null, failure: null, branch: 'main', changedAt: 5 } } }] }),
  mergeTrain: () => [{ projectKey: 'overdeck', projectName: 'Overdeck', enabled: true, generations: [{ name: 'uat/1', status: 'ready', builtAt: 't1', members: [{ issueId: 'PAN-1', mergeOrder: 1, title: 'one' }] }] }],
};

/** What `watched-reads.ts` compares. */
const keyOf = (source: Source, data: unknown): string => {
  const { changeKey } = announcedSources[source];
  return JSON.stringify(changeKey ? changeKey(data as never) : data);
};
const keyAfter = async (source: Source, edit: Edit = () => {}): Promise<string> => {
  const next = ANSWERS[source]!();
  edit(next);
  now.answers[source] = next;
  return keyOf(source, await announcedSources[source].read());
};

describe('announced answers', () => {
  beforeEach(() => {
    now.answers = {};
    allSessionTrees.mockReset().mockImplementation(async () => answer('sessionTrees'));
    readWorkspaceStackHealth.mockReset().mockImplementation(async () => answer('workspaceStacks'));
  });

  it.each<[string, Source, Edit]>([
    ['the host numbers', 'systemHealth', (health) => {
      Object.assign(health, { updatedAt: 't2', topConsumers: [] });
      health.host.metrics = { cpuPercent: 90, availableMemoryBytes: 4 };
      health.host.reasons = [reason({ message: '19 GB left', observed: 19 }), inotify(81.4)];
      health.admission.availableMemoryBytes = 4;
      health.agents.reverse();
    }],
    ['the load and the heartbeat', 'machines', (machines) => {
      machines.self.load = { cpu: 9 };
      Object.assign(machines.links[0], { lastHeartbeatAt: 't2', load: { cpu: 9 }, routes: [] });
      machines.inbound[0].lastUsedAt = 't2';
    }],
    ['the time of the last success', 'conversationSearch', (status) => { Object.assign(status.health, { lastSuccessAt: 't2', lastEmbedSuccessAt: 't2' }); }],
    ['the time of a scan', 'deckProjects', (projects) => { projects.scan.projects.overdeck.scannedAt = 't2'; }],
    ['the durations, and a start that the server made up,', 'sessionTrees', ([tree]) => {
      tree.features[0].sessions[0].duration = 130;
      tree.features[0].sessions[1].startedAt = 'made up 2';
      tree.features[0].sessions[2].startedAt = 'made up 2';
    }],
    ['the board', 'flywheelStatus', (status) => {
      status.generatedAt = 't2';
      Object.assign(status.inFlight[0], { cost: 2, stage: 'review', stageSince: 't2' });
    }],
    ['the ages', 'workspaceStacks', (stacks) => {
      stacks.workspaces['PAN-1'].stackHealth.reasons = ['overdeck-feature-pan-1-db-1 stuck Created for 91s'];
      stacks.workspaces['PAN-1'].stackHealth.lastObserved = 't2';
      stacks.containers[0].status = 'Up 6 minutes (healthy)';
      stacks.containers[2].status = 'Up 6 minutes';
      stacks.containers.reverse();
    }],
    ['a fact that a pulse confirmed again within 5 minutes', 'projectFreshness', (body) => { body.asOf = 11 * STEP; body.projects[0].facts.issues.at = 10 * STEP - 1; }],
    ['what no chip shows', 'mergeTrain', (projects) => { projects[0].generations[0].builtAt = 't2'; }],
  ])('stays the same when only %s of %s moved', async (_what, source, edit) => {
    expect(await keyAfter(source, edit)).toBe(await keyAfter(source));
  });

  it.each<[string, Source, Edit]>([
    ['a new state', 'systemHealth', (health) => { health.state = 'critical'; }],
    ['a reason of the host', 'systemHealth', (health) => { health.host.reasons.pop(); }],
    ['a reason of the admission', 'systemHealth', (health) => { health.admission.reasons = [reason({ domain: 'admission' })]; }],
    ['another agent with the same reason', 'systemHealth', (health) => { health.agents[0].id = 'agent-c'; }],
    ['a reason of a service', 'systemHealth', (health) => { health.services[0].reasons = [reason({ domain: 'service' })]; }],
    ['another severity', 'systemHealth', (health) => { health.host.reasons[0].severity = 'critical'; }],
    ['one percent more file watchers', 'systemHealth', (health) => { health.host.reasons[1].observed = 82.2; }],
    ['a link that went offline', 'machines', (machines) => { machines.links[0].state = 'offline'; }],
    ['a hidden machine', 'machines', (machines) => { machines.links[0].hidden = true; }],
    ['an unlinked machine', 'machines', (machines) => { machines.inbound = []; }],
    ['a setting of this machine', 'machines', (machines) => { machines.self.shareConversations = false; }],
    ['a missing permission', 'githubApp', (app) => { app.missingSince = 't2'; }],
    ['a search error', 'conversationSearch', (status) => { status.health.lastErrorAt = 't2'; }],
    ['the first success', 'conversationSearch', (status) => { status.health.lastSuccessAt = null; }],
    ['the first embedded text', 'conversationSearch', (status) => { status.health.lastEmbedSuccessAt = null; }],
    ['an indexed conversation', 'conversationSearch', (status) => { status.chunkCount = 6; }],
    ['a new issue row', 'deckProjects', (projects) => { projects.issues.push({ issueId: 'PAN-2' }); }],
    ['a failed scan', 'deckProjects', (projects) => { projects.scan.projects.overdeck.state = 'failed'; }],
    ['a renamed project', 'deckProjects', (projects) => { projects.registered[0].name = 'New'; }],
    ['a new session', 'sessionTrees', ([tree]) => { tree.features[0].sessions.push({ sessionId: 'new', startedAt: 't2', duration: 1 }); }],
    ['a restarted session', 'sessionTrees', ([tree]) => { tree.features[0].sessions[0].startedAt = 't2'; }],
    ['another presence', 'sessionTrees', ([tree]) => { tree.features[0].sessions[0].presence = 'ended'; }],
    ['a paused run', 'flywheelStatus', (status) => { status.run = 'paused'; }],
    ['a new tick', 'flywheelStatus', (status) => { status.lastTick = { at: 't2' }; }],
    ['a container that starts again', 'workspaceStacks', (stacks) => { stacks.containers[0].status = 'Up 2 seconds (health: starting)'; }],
    ['a container that went', 'workspaceStacks', (stacks) => { stacks.containers.shift(); }],
    ['a stack that got healthy', 'workspaceStacks', (stacks) => { Object.assign(stacks.workspaces['PAN-1'].stackHealth, { healthy: true, reasons: [] }); }],
    ['a stack that was reclaimed', 'workspaceStacks', (stacks) => { stacks.workspaces['PAN-1'].stackHealth.reclaimed = ['overdeck-feature-pan-1-db-1']; }],
    ['a fact that is 5 minutes newer', 'projectFreshness', (body) => { body.projects[0].facts.issues.at = 10 * STEP; }],
    ['a fact that was read for the first time', 'projectFreshness', (body) => { body.projects[0].facts.main.at = 9 * STEP; }],
    ['a new commit', 'projectFreshness', (body) => { body.projects[0].facts.main.changedAt = 6; }],
    ['a read that failed', 'projectFreshness', (body) => { body.projects[0].facts.issues.failure = { reason: 'offline', since: 1 }; }],
    ['a project that became old', 'projectFreshness', (body) => { body.projects[0].gap = 'old'; }],
    ['a new member of a batch', 'mergeTrain', (projects) => { projects[0].generations[0].members.push({ issueId: 'PAN-2', mergeOrder: 2 }); }],
    ['a batch in another state', 'mergeTrain', (projects) => { projects[0].generations[0].status = 'merged'; }],
  ])('changes for %s (%s)', async (_what, source, edit) => {
    expect(await keyAfter(source, edit)).not.toBe(await keyAfter(source));
  });

  it('takes the trees in any order for the same answer, because a page asks in its own (PAN-7515)', () => {
    const [tree] = ANSWERS.sessionTrees!() as [object];
    const other = { projectKey: 'myn', features: [] };
    expect(keyOf('sessionTrees', [other, tree])).toBe(keyOf('sessionTrees', [tree, other]));
  });

  it('reads the body of its route, so that what the route served can be compared (PAN-7515)', async () => {
    for (const source of ['systemHealth', 'machines', 'githubApp', 'conversationSearch', 'sessionTrees'] as const) {
      now.answers[source] = ANSWERS[source]!();
      expect(await announcedSources[source].read()).toEqual(ANSWERS[source]!());
    }
    now.answers.deckProjects = ANSWERS.deckProjects!();
    const { registered, ...answered } = ANSWERS.deckProjects!() as { registered: unknown };
    expect(await announcedSources.deckProjects.read()).toEqual({ answer: answered, registered });
  });

  it('asks for the trees by the names that the page uses, with the agents of the read model', async () => {
    await keyAfter('sessionTrees');
    expect(allSessionTrees).toHaveBeenCalledWith(['Overdeck', 'myn'], ['agent']);
  });

  it('gives a string for each issue with containers, and changes only that of the issue whose stack changed', async () => {
    const before = JSON.parse(await keyAfter('workspaceStacks')) as Record<string, string>;
    expect(readWorkspaceStackHealth).toHaveBeenCalledWith(['PAN-1', 'PAN-12']);
    expect(Object.keys(before)).toEqual(['PAN-1', 'PAN-12']);
    const after = JSON.parse(await keyAfter('workspaceStacks', (stacks) => { stacks.containers[2].status = 'Exited (1) 2 seconds ago'; })) as Record<string, string>;
    expect(after['PAN-1']).toBe(before['PAN-1']);
    expect(after['PAN-12']).not.toBe(before['PAN-12']);
  });

  it('fails when Docker does not answer, so that the pages poll, and asks nothing when no issue has containers', async () => {
    await expect(keyAfter('workspaceStacks', (stacks) => { stacks.containers = []; })).rejects.toThrow('no containers');
    readWorkspaceStackHealth.mockClear();
    expect(await keyAfter('workspaceStacks', (stacks) => { for (const issue of stacks.issues) issue.resourceDetails.dockerContainerCount = 0; })).toBe('{}');
    expect(readWorkspaceStackHealth).not.toHaveBeenCalled();
  });
});
