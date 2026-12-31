/**
 * page-status-announced (PAN-7355) — the answers of `page-status.ts` that replaced
 * the polls of the Command Deck and its sidebar.
 *
 * For a `large` one the stream sends only its name, and the page reads the answer's
 * own route, which keeps its own access rule. What `read` returns for it never
 * leaves the server: it is the body of that route, and `changeKey` is what counts as
 * a change. So the key holds the parts that a page shows, and leaves out what moves
 * by itself, such as a duration or a load. The route records its body by the same key
 * (`servedPageAnswer`, PAN-7515). Only `mergeTrain`, which no first page reads, is
 * shortened in `read`.
 *
 * `everyMs` is at most the interval of the poll that the source replaced, so new
 * data shows as fast as before. The modules are imported on first use, as in
 * `page-status.ts`; none of them may import that file.
 */
import { type CheckedFact, type HealthReason, type MachinesResponse, projectDeckKey, type ProjectFreshnessBody, type ProjectSessionTree, type SystemHealthSnapshot } from '@overdeck/contracts';
import { conversationListMark } from './conversation-list-mark.js';
import type { getConversationSearchStatus } from './conversation-search-status.js';
import type { WatchedSource } from './watched-reads.js';

const FACT_AGE_STEP_MS = 5 * 60_000;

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
  projectFreshness: '/api/registered-projects/freshness',
} as const;

/** The state and what is wrong, not the host's numbers. The file-watcher banner also shows how full that budget is, in whole percent. */
function shownSystemHealth({ state, host, admission, agents, services }: SystemHealthSnapshot): unknown {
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
function shownMachines({ self: { load: _, ...self }, links, inbound }: MachinesResponse): unknown {
  return { self, links: links.map(({ id, label, state, hidden }) => [id, label, state, hidden]), inbound: inbound.map(({ tokenId }) => tokenId) };
}

/**
 * Not the time of each success, but what the page reads from it (PAN-8159): whether the last failure is over, which
 * hides the strip of a stopped key, and whether the key works again, which forgets that the strip was dismissed.
 */
function shownConversationSearch({ health: { lastSuccessAt, lastEmbedSuccessAt, ...health }, ...status }: Awaited<ReturnType<typeof getConversationSearchStatus>>): unknown {
  const isAfterFailure = (at: string | null) => at !== null && (health.lastErrorAt === null || at >= health.lastErrorAt);
  return { ...status, health, failureOver: isAfterFailure(lastSuccessAt), keyWorks: isAfterFailure(lastEmbedSuccessAt) };
}

async function shownMergeTrain(): Promise<unknown> {
  const { getMergeTrainGenerationsPayload, mergeTrainMembersView } = await import('../routes/merge-train.js');
  return mergeTrainMembersView(await getMergeTrainGenerationsPayload());
}

/** What the page's `fetchProjects` reads from two routes. */
async function deckProjects() {
  const [{ readResourceAllocatedIssues }, { registeredProjectRows }] = await Promise.all([
    import('../../../lib/overdeck/issue-reads.js'), import('../routes/misc/meta.js'),
  ]);
  return { answer: await readResourceAllocatedIssues(true, true), registered: registeredProjectRows() };
}

/** Without the times of the scans. */
function shownDeckProjects({ answer, registered }: Awaited<ReturnType<typeof deckProjects>>): unknown {
  if (Array.isArray(answer)) return answer;
  const scans = Object.entries(answer.scan.projects).map(([key, { scannedAt: _, ...scan }]) => [key, scan]);
  return { issues: answer.issues, scans, registered };
}

/** The trees of every registered project. */
async function sessionTrees(): Promise<ProjectSessionTree[]> {
  const [{ allSessionTrees }, { listProjectsSync }, { readAgentWaitFacts }] = await Promise.all([
    import('../routes/projects.js'), import('../../../lib/projects.js'), import('./agent-snapshots-access.js'),
  ]);
  const keys = listProjectsSync().map(({ key, config }) => projectDeckKey({ key, name: config.name }));
  return allSessionTrees(keys, readAgentWaitFacts().agents);
}

/**
 * The page counts a duration on by itself. A node without one can have a `startedAt` that the server made up for this
 * read, so that is left out with it. Sorted: a page asks for the projects in its own order.
 */
function shownSessionTrees(trees: readonly ProjectSessionTree[]): unknown {
  return trees.toSorted((a, b) => a.projectKey.localeCompare(b.projectKey)).map((tree) => ({
    ...tree,
    features: tree.features.map((feature) => ({
      ...feature,
      sessions: feature.sessions.map(({ duration, startedAt, ...session }) => (duration ? { ...session, startedAt } : session)),
    })),
  }));
}

async function flywheelStatus() {
  const [{ deriveFlywheelStatus }, { serverFlywheelStatusDeps }] = await Promise.all([
    import('../../../lib/flywheel/derive-status.js'), import('../routes/flywheel.js'),
  ]);
  return deriveFlywheelStatus({ deps: serverFlywheelStatusDeps() });
}

/** What the sidebar and Needs you show. The board and the health strip move all the time; the Flywheel page polls them. */
const shownFlywheelStatus = ({ run, lastTick, previousRun }: Awaited<ReturnType<typeof flywheelStatus>>): unknown => ({ run, lastTick, previousRun });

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
    const health = workspaces[issueId.toUpperCase()]?.stackHealth;
    const states = (containers ?? []).filter(({ name }) => name.includes(`feature-${issueId.toLowerCase()}-`)).map(({ name, status }) => `${name}:${containerState(status)}`).sort();
    // The reasons contain ages.
    return [issueId, JSON.stringify([health?.healthy, health?.reclaimed, health?.reasons.map((reason) => reason.replace(/\d/g, '')), states])];
  }));
}

const projectFreshness = async () => (await import('./project-freshness.js')).readProjectFreshness(Date.now());

/** Without `asOf`, and the times in steps of 5 minutes: a page may show a fact as older than it is, never as younger. */
function shownProjectFreshness({ projects }: ProjectFreshnessBody): unknown {
  const inSteps = <T extends CheckedFact>(fact: T): T => ({ ...fact, at: fact.at === null ? null : Math.floor(fact.at / FACT_AGE_STEP_MS) });
  return projects.map(({ facts, ...project }) => ({ ...project, facts: Object.entries(facts).map(([name, fact]) => [name, inSteps(fact)]) }));
}

export const announcedSources: Record<keyof typeof ANNOUNCED_ROUTES, WatchedSource> = {
  // The list as a page reads it: the first 500 rows, no filter.
  conversations: { everyMs: 10_000, large: true, changeKey: conversationListMark, read: async () => (await import('./conversation-list-merged.js')).getMergedConversationList(500, 0) },
  // One small query. The page compares the stamp of the conversation it shows.
  scheduledMessages: { everyMs: 10_000, read: async () => (await import('../../../lib/overdeck/conversation-scheduled-messages.js')).scheduledMessageStamps() },
  // `page-status.ts` also reads it after an event that names a new state.
  systemHealth: { everyMs: 15_000, large: true, changeKey: shownSystemHealth, read: async () => (await import('./system-health-service.js')).getAcceptedSystemHealthSnapshot() },
  machines: { everyMs: 30_000, large: true, changeKey: shownMachines, read: async () => (await import('../routes/machines.js')).buildMachinesResponse() },
  githubApp: { everyMs: 60_000, large: true, read: async () => (await import('./github-app-check-service.js')).gitHubAppCheckSnapshot() },
  conversationSearch: { everyMs: 60_000, large: true, changeKey: shownConversationSearch, read: async () => (await import('./conversation-search-status.js')).getConversationSearchStatus() },
  mergeTrain: { everyMs: 60_000, large: true, read: shownMergeTrain },
  deckProjects: { everyMs: 30_000, large: true, changeKey: shownDeckProjects, read: deckProjects },
  sessionTrees: { everyMs: 30_000, large: true, changeKey: shownSessionTrees, read: sessionTrees },
  flywheelStatus: { everyMs: 30_000, large: true, changeKey: shownFlywheelStatus, read: flywheelStatus },
  projectFreshness: { everyMs: 60_000, large: true, changeKey: shownProjectFreshness, read: projectFreshness },
  // Small: the page compares it with the last one and reads the workspace of each issue that differs.
  workspaceStacks: { everyMs: 30_000, read: workspaceStacks },
};
