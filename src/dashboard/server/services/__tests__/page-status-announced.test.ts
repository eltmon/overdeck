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

import { announcedSources } from '../page-status-announced.js';

type Source = keyof typeof announcedSources;
type Edit = (answer: any) => void;

const reason = (over: object = {}) => ({ code: 'host.memory.soft', domain: 'host', severity: 'warning', message: '20 GB left', observed: 20, ...over });
const inotify = (observed: number) => reason({ code: 'host.linux.inotify_watches.warning', observed });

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
  conversationSearch: () => ({ enabled: true, available: true, chunkCount: 5, health: { lastErrorAt: null, lastErrorReason: null, lastSuccessAt: 't1', watcher: null } }),
  mergeTrain: () => [{ projectKey: 'overdeck', projectName: 'Overdeck', enabled: true, generations: [{ name: 'uat/1', status: 'ready', builtAt: 't1', members: [{ issueId: 'PAN-1', mergeOrder: 1, title: 'one' }] }] }],
};

const keyAfter = async (source: Source, edit: Edit = () => {}): Promise<string> => {
  const next = ANSWERS[source]!();
  edit(next);
  now.answers[source] = next;
  return JSON.stringify(await announcedSources[source].read());
};

describe('announced answers', () => {
  beforeEach(() => { now.answers = {}; });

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
    ['the time of the last success', 'conversationSearch', (status) => { status.health.lastSuccessAt = 't2'; }],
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
    ['an indexed conversation', 'conversationSearch', (status) => { status.chunkCount = 6; }],
    ['a new member of a batch', 'mergeTrain', (projects) => { projects[0].generations[0].members.push({ issueId: 'PAN-2', mergeOrder: 2 }); }],
    ['a batch in another state', 'mergeTrain', (projects) => { projects[0].generations[0].status = 'merged'; }],
  ])('changes for %s (%s)', async (_what, source, edit) => {
    expect(await keyAfter(source, edit)).not.toBe(await keyAfter(source));
  });
});
