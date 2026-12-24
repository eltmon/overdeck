/**
 * page-status-announced (PAN-7355) — the answers of `page-status.ts` that replaced
 * the polls of the Command Deck and its sidebar.
 *
 * For a `large` one the stream sends only its name, and the page reads the answer's
 * own route, which keeps its own access rule. What `read` returns for it never
 * leaves the server: it is only what counts as a change. So it holds the parts that
 * a page shows, and leaves out what moves by itself, such as a duration or a load.
 *
 * `everyMs` is at most the interval of the poll that the source replaced, so new
 * data shows as fast as before. The modules are imported on first use, as in
 * `page-status.ts`; none of them may import that file.
 */
import { type HealthReason, projectDeckKey } from '@overdeck/contracts';
import type { WatchedSource } from './watched-reads.js';

/** The route that a page reads after a change. Its access rule decides who learns that it changed from `GET /api/page-status`. */
export const ANNOUNCED_ROUTES = {
  conversations: '/api/conversations',
  scheduledMessages: '/api/conversations/-/scheduled-messages',
  systemHealth: '/api/system/health',
  machines: '/api/machines',
  githubApp: '/api/github/app',
  conversationSearch: '/api/settings/conversation-search/status',
  mergeTrain: '/api/merge-train/generations',
  deckProjects: '/api/issues/resource-allocated',
  sessionTrees: '/api/session-trees',
  flywheelStatus: '/api/flywheel/status',
  workspaceStacks: '/api/workspace-stack-health',
} as const;

/** The state and what is wrong, not the host's numbers. The file-watcher banner also shows how full that budget is, in whole percent. */
async function shownSystemHealth(): Promise<unknown> {
  const { state, host, admission, agents, services } = await (await import('./system-health-service.js')).getAcceptedSystemHealthSnapshot();
  const shown = (reasons: readonly HealthReason[], agentId = '') => reasons.map(({ domain, code, severity, observed }) =>
    [agentId, domain, code, severity, code.startsWith('host.linux.inotify_watches.') && observed !== undefined ? Math.round(observed) : null].join(' '));
  return {
    state,
    // Sorted: the order of the agents can follow the memory they use.
    reasons: [
      ...shown(host.reasons), ...shown(admission.reasons),
      ...agents.flatMap(({ id, reasons }) => shown(reasons, id)), ...services.flatMap(({ reasons }) => shown(reasons)),
    ].sort(),
  };
}

/** Which machines there are and how each link stands, not their load or their last heartbeat. */
async function shownMachines(): Promise<unknown> {
  const { self: { load: _, ...self }, links, inbound } = await (await import('../routes/machines.js')).buildMachinesResponse();
  return { self, links: links.map(({ id, label, state, hidden }) => [id, label, state, hidden]), inbound: inbound.map(({ tokenId }) => tokenId) };
}

async function shownConversationSearch(): Promise<unknown> {
  const { health: { lastSuccessAt: _, ...health }, ...status } = await (await import('./conversation-search-status.js')).getConversationSearchStatus();
  return { ...status, health };
}

async function shownMergeTrain(): Promise<unknown> {
  const { getMergeTrainGenerationsPayload, mergeTrainMembersView } = await import('../routes/merge-train.js');
  return mergeTrainMembersView(await getMergeTrainGenerationsPayload());
}

/** What the page's `fetchProjects` reads from two routes, without the times of the scans. */
async function shownDeckProjects(): Promise<unknown> {
  const [{ readResourceAllocatedIssues }, { registeredProjectRows }] = await Promise.all([
    import('../../../lib/overdeck/issue-reads.js'), import('../routes/misc/meta.js'),
  ]);
  const answer = await readResourceAllocatedIssues(true, true);
  if (Array.isArray(answer)) return answer;
  const scans = Object.entries(answer.scan.projects).map(([key, { scannedAt: _, ...scan }]) => [key, scan]);
  return { issues: answer.issues, scans, registered: registeredProjectRows() };
}

/**
 * The trees of every registered project. The page counts a duration on by itself. A node without one can have a
 * `startedAt` that the server made up for this read, so that is left out with it.
 */
async function shownSessionTrees(): Promise<unknown> {
  const [{ allSessionTrees }, { listProjectsSync }, { readAgentWaitFacts }] = await Promise.all([
    import('../routes/projects.js'), import('../../../lib/projects.js'), import('./agent-snapshots-access.js'),
  ]);
  const keys = listProjectsSync().map(({ key, config }) => projectDeckKey({ key, name: config.name }));
  const trees = await allSessionTrees(keys, readAgentWaitFacts().agents);
  return trees.map((tree) => ({
    ...tree,
    features: tree.features.map((feature) => ({
      ...feature,
      sessions: feature.sessions.map(({ duration, startedAt, ...session }) => (duration ? { ...session, startedAt } : session)),
    })),
  }));
}

/** What the sidebar and Needs you show. The board and the health strip move all the time; the Flywheel page polls them. */
async function shownFlywheelStatus(): Promise<unknown> {
  const [{ deriveFlywheelStatus }, { serverFlywheelStatusDeps }] = await Promise.all([
    import('../../../lib/flywheel/derive-status.js'), import('../routes/flywheel.js'),
  ]);
  const { run, lastTick, previousRun } = await deriveFlywheelStatus({ deps: serverFlywheelStatusDeps() });
  return { run, lastTick, previousRun };
}

/** `healthy`, `unhealthy` or `starting` from `Up 5 minutes (healthy)`, else the first word, without any time. */
const containerState = (status: string): string => /\((?:health: )?(healthy|unhealthy|starting)\)/.exec(status)?.[1] ?? status.split(' ')[0] ?? '';

/**
 * For each issue with containers, one string that changes when its stack does. The container numbers of the page
 * cannot stand for it: `docker stats` calls a starting container running, and an app can fail while its container stays up.
 */
async function workspaceStacks(): Promise<Record<string, string>> {
  const [{ getCachedResourceAllocatedIssues }, { readWorkspaceStackHealth }] = await Promise.all([
    import('./resource-discovery.js'), import('../routes/workspaces/workspace-data.js'),
  ]);
  const issueIds = (await getCachedResourceAllocatedIssues()).filter(({ resourceDetails }) => resourceDetails.dockerContainerCount > 0).map(({ issueId }) => issueId);
  if (issueIds.length === 0) return {};
  const { workspaces, containers = null } = await readWorkspaceStackHealth(issueIds);
  // The listing answers with no containers when Docker does not answer in time; that must not look like stacks that went.
  if (containers?.length === 0) throw new Error('Docker listed no containers');
  return Object.fromEntries(issueIds.map((issueId) => {
    const workspace = workspaces[issueId.toUpperCase()];
    const health = workspace && 'stackHealth' in workspace ? workspace.stackHealth : null;
    const states = (containers ?? []).filter(({ name }) => name.includes(`feature-${issueId.toLowerCase()}-`)).map(({ name, status }) => `${name}:${containerState(status)}`).sort();
    // The reasons contain ages.
    return [issueId, JSON.stringify([health?.healthy, health?.reclaimed, health?.reasons.map((reason) => reason.replace(/\d/g, '')), states])];
  }));
}

export const announcedSources: Record<keyof typeof ANNOUNCED_ROUTES, WatchedSource> = {
  conversations: { everyMs: 10_000, large: true, read: async () => (await import('./conversation-list-mark.js')).conversationListMark() },
  // One small query. The page compares the stamp of the conversation it shows.
  scheduledMessages: { everyMs: 10_000, read: async () => (await import('../../../lib/overdeck/conversation-scheduled-messages.js')).scheduledMessageStamps() },
  // `page-status.ts` also reads it after an event that names a new state.
  systemHealth: { everyMs: 15_000, large: true, read: shownSystemHealth },
  machines: { everyMs: 30_000, large: true, read: shownMachines },
  githubApp: { everyMs: 60_000, large: true, read: async () => (await import('./github-app-check-service.js')).gitHubAppCheckSnapshot() },
  conversationSearch: { everyMs: 60_000, large: true, read: shownConversationSearch },
  mergeTrain: { everyMs: 60_000, large: true, read: shownMergeTrain },
  deckProjects: { everyMs: 30_000, large: true, read: shownDeckProjects },
  sessionTrees: { everyMs: 30_000, large: true, read: shownSessionTrees },
  flywheelStatus: { everyMs: 30_000, large: true, read: shownFlywheelStatus },
  // Small: the page compares it with the last one and reads the workspace of each issue that differs.
  workspaceStacks: { everyMs: 30_000, read: workspaceStacks },
};
