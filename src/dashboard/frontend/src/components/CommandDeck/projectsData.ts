/**
 * projectsData — shared project list fetch/shape for the project-scoped nav
 * (PAN-1561). Both the App Sidebar (project rail) and the CommandDeck (project
 * workspace) read this via the same react-query key `command-deck-projects`,
 * so the network request is deduped and both surfaces agree on the list.
 */
import type { QueryClient } from '@tanstack/react-query';
import { compareIssueIds, projectDeckKey } from '@overdeck/contracts';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { ALL_PROJECTS_KEY } from '../../lib/deckKeys';
import { fetchRegisteredProjects } from '../../lib/registeredProjects';
import type { ProjectScanGap } from './projectScan';
import type { ProjectFeature } from './ProjectTree/feature-types';

/** Sentinel deck key for the "No project" bucket — conversations/terminals not
 * under any registered project (PAN-1561). */
export const NO_PROJECT_KEY = '__no-project__';
export const NO_PROJECT_LABEL = 'No project';
export { ALL_PROJECTS_KEY, ALL_PROJECTS_LABEL } from '../../lib/deckKeys';

/**
 * PAN-5343 H-D17: true only for a deck key that names a registered project —
 * not null or empty, not the No project bucket, not the All projects deck.
 */
export function isRealProjectKey(key: string | null | undefined): key is string {
  return !!key && key !== NO_PROJECT_KEY && key !== ALL_PROJECTS_KEY;
}

export interface RegisteredProjectLite {
  key: string;
  name?: string;
  path: string;
  /** PAN-5153: "owner/repo" from projects.yaml `github_repo`, or null. */
  githubRepo?: string | null;
  /** PAN-5161: "group/repo" from projects.yaml `gitlab_repo`, or null. */
  gitlabRepo?: string | null;
  /** PAN-5161: projects.yaml `owner`, the sidebar group label, or null. */
  owner?: string | null;
  /** Every issue prefix of the project, upper case (PAN-6887). */
  issuePrefixes?: string[];
  /** The main issue prefix; the only one an older server sends. */
  linearTeam?: string | null;
}

/** The project's issue prefixes, also from a server that sends only the main one. */
export function issuePrefixesOf(project: RegisteredProjectLite): string[] {
  return project.issuePrefixes ?? (project.linearTeam ? [project.linearTeam] : []);
}

/**
 * PAN-4651 D-4651-13: which local project holds each git origin slug (lower
 * case), and whether Combine matching repositories across machines is on.
 * `useFleetProjects` (sidebar/OtherMachineProjects.tsx) keeps it current from
 * `GET /api/fleet/projects`; until that answers, nothing is combined.
 */
export interface FleetProjectIndex {
  combine: boolean;
  localKeyByOrigin: ReadonlyMap<string, string>;
}

let fleetProjectIndex: FleetProjectIndex = { combine: true, localKeyByOrigin: new Map() };

export function setFleetProjectIndex(index: FleetProjectIndex): void {
  fleetProjectIndex = index;
}

/** Strips trailing `/`s, keeping a root path of `/` as `/` rather than empty. */
function stripTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
}

/** PAN-6385: a path-aware containment check — a trailing slash on either side
 * (or a project rooted at `/`) must not make a folder look "outside" its
 * project. Mirrors isPathInside in src/lib/conversations/effective-project.ts. */
function isPathInside(cwd: string, root: string): boolean {
  const normalizedCwd = stripTrailingSlashes(cwd);
  const normalizedRoot = stripTrailingSlashes(root);
  if (normalizedRoot === '/') return normalizedCwd.startsWith('/');
  return normalizedCwd === normalizedRoot || normalizedCwd.startsWith(`${normalizedRoot}/`);
}

/** The project a conversation effectively belongs to (PAN-1577): the explicit
 * `projectKey` override when set, otherwise the registered project whose path
 * contains `cwd`. Null when neither resolves — the single source of truth for
 * every "is this conversation already in project X" check (grouping, the move
 * pickers' current-project indicator, and drag-drop's no-op detection) so they
 * can't disagree with each other. PAN-4651: with Combine on, a linked
 * machine's conversation belongs to the local project with its git origin. */
export function resolveEffectiveProjectKey(
  conv: { cwd?: string | null; projectKey?: string | null; origin?: string | null; gitOrigin?: string | null },
  registeredProjects: readonly RegisteredProjectLite[],
  fleet: FleetProjectIndex = fleetProjectIndex,
): string | null {
  if (conv.origin === 'linked' && fleet.combine && conv.gitOrigin) {
    const local = fleet.localKeyByOrigin.get(conv.gitOrigin.toLowerCase());
    if (local) return local;
  }
  if (conv.projectKey) return conv.projectKey;
  const cwd = conv.cwd;
  if (!cwd) return null;
  const matched = registeredProjects.find((rp) => rp.path && isPathInside(cwd, rp.path));
  return matched?.key ?? null;
}

/** Resolve a conversation's effective project record for consumers that need its display name. */
export function resolveConversationProject(
  conv: { cwd?: string | null; projectKey?: string | null },
  registeredProjects: readonly RegisteredProjectLite[],
): RegisteredProjectLite | null {
  const key = resolveEffectiveProjectKey(conv, registeredProjects);
  return key ? registeredProjects.find((project) => project.key === key) ?? null : null;
}

/** The project a conversation is grouped under; key NO_PROJECT_KEY means No project. */
export interface ConversationProjectRef {
  key: string;
  label: string;
}

const NO_PROJECT_REF: ConversationProjectRef = { key: NO_PROJECT_KEY, label: NO_PROJECT_LABEL };

type ConversationProjectFields = { cwd?: string | null; projectKey?: string | null; origin?: string | null; gitOrigin?: string | null };

/**
 * PAN-6990: the one answer to "which project is this conversation in" for the
 * All projects list's group, the header project line and the Not-in-a-project
 * chip. No project when the effective key is null or not registered.
 */
export function conversationProjectRef(
  conv: ConversationProjectFields,
  registeredProjects: readonly RegisteredProjectLite[],
  fleet: FleetProjectIndex = fleetProjectIndex,
): ConversationProjectRef {
  const key = resolveEffectiveProjectKey(conv, registeredProjects, fleet);
  const project = key ? registeredProjects.find((p) => p.key === key) : undefined;
  return project ? { key: project.key, label: project.name || project.key } : NO_PROJECT_REF;
}

/** PAN-6385: what the conversation header shows for its project; null = No project. */
export interface ConversationProjectChip { key: string; name: string; path: string; folderOutsideProject: boolean }

export function describeConversationProject(
  conv: ConversationProjectFields,
  registeredProjects: readonly RegisteredProjectLite[],
  fleet: FleetProjectIndex = fleetProjectIndex,
): ConversationProjectChip | null {
  const ref = conversationProjectRef(conv, registeredProjects, fleet);
  if (ref.key === NO_PROJECT_KEY) return null;
  const project = registeredProjects.find((p) => p.key === ref.key)!;
  const cwd = conv.cwd ?? '';
  const local = conv.origin !== 'linked' && conv.origin !== 'vault';
  const inside = !!cwd && !!project.path && isPathInside(cwd, project.path);
  return { key: project.key, name: ref.label, path: project.path, folderOutsideProject: local && !!cwd && !!project.path && !inside };
}

/** True when a conversation doesn't resolve to any registered project — i.e. it
 * belongs in the No-project bucket. */
export function isUnscopedConversation(
  conv: ConversationProjectFields,
  registeredProjects: readonly RegisteredProjectLite[],
  fleet: FleetProjectIndex = fleetProjectIndex,
): boolean {
  return conversationProjectRef(conv, registeredProjects, fleet).key === NO_PROJECT_KEY;
}

export interface ProjectData {
  key: string;
  name: string;
  path: string;
  /** PAN-5153: "owner/repo" for registered projects; undefined for issue-only groups. */
  githubRepo?: string | null;
  /** PAN-5161: "group/repo" for registered projects; undefined for issue-only groups. */
  gitlabRepo?: string | null;
  /** PAN-5161: the projects.yaml `owner` label for registered projects. */
  owner?: string | null;
  /** Every issue prefix of a registered project; the search finds `PAN-7679` by it (PAN-7679). */
  issuePrefixes?: string[];
  /**
   * PAN-7251: set while `features` may miss issues, so "none" must not be shown.
   * `waiting`: the server has not scanned the project since its start. `deferred`:
   * nor will it soon, because nothing is under way in it (PAN-7681). `asleep`: nor
   * will it while the project sleeps (PAN-7684). `failed`: its scans failed so far.
   * Absent: scanned, or a server that does not say.
   */
  scan?: ProjectScanGap;
  /** With `scan`: `features` has rows of this earlier scan, marked `kept`. */
  keptAt?: string;
  /** With `waiting`: the limit for looks at GitHub refused it, and then the server asks again (PAN-7499). */
  nextTryAt?: string;
  features: ProjectFeature[];
}

export function filterSpecOnlyPlanned(
  features: ProjectFeature[],
  showPlannedBacklog: boolean,
): ProjectFeature[] {
  if (showPlannedBacklog) return features;
  return features.filter((feature) => feature.specOnlyPlanned !== true);
}

export function groupProjects(issues: ProjectFeature[]): ProjectData[] {
  const grouped = new Map<string, ProjectData>();

  for (const issue of issues) {
    const existing = grouped.get(issue.projectName);
    if (existing) {
      existing.features.push(issue);
      continue;
    }

    grouped.set(issue.projectName, {
      key: issue.projectName,
      name: issue.projectName,
      path: issue.projectName,
      features: [issue],
    });
  }

  return [...grouped.values()]
    .map((project) => ({
      ...project,
      features: [...project.features].sort((a, b) => compareIssueIds(a.issueId, b.issueId)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function readMembershipSuccess(response: Response): Promise<true> {
  const body = await response.json() as unknown;
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const result = body as Record<string, unknown>;
    if (result.status === 'unavailable') {
      const message = typeof result.message === 'string'
        ? result.message
        : 'Pipeline membership could not be loaded';
      const reason = typeof result.reason === 'string' ? result.reason : 'gather_failed';
      throw new Error(`${message} (${reason})`);
    }
  }
  return true;
}

/**
 * PAN-3527 — a membership read that failed for a temporary reason: the server's
 * snapshot is still loading after a restart, the request never reached the
 * server, or a proxy answered for a backend that is down. Callers retry it and
 * keep what they last showed; it is not an answer about the project.
 * `retryAfterMs` carries the server's `Retry-After` hint when it sent one.
 */
export class MembershipTransientError extends Error {
  readonly retryAfterMs: number | undefined;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'MembershipTransientError';
    this.retryAfterMs = retryAfterMs;
  }
}

export function isMembershipTransientError(error: unknown): error is MembershipTransientError {
  return error instanceof MembershipTransientError;
}

/** Proxy statuses Traefik returns while the dashboard backend is restarting. */
const TRANSIENT_PROXY_STATUSES = new Set([502, 503, 504]);

function parseRetryAfterMs(response: Response): number | undefined {
  const raw = response.headers?.get?.('Retry-After');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(raw);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

export async function fetchProjectPipelineMembership(
  projectKey: string,
  signal?: AbortSignal,
): Promise<true> {
  let response: Response;
  try {
    // Bounded: a GET hung against a restarting server must fail and retry
    // instead of pinning the query in its first load.
    response = await fetchWithTimeout(
      `/api/pipeline/membership?project=${encodeURIComponent(projectKey)}`,
      signal ? { signal } : {},
    );
  } catch (error) {
    // Query cancellation (e.g. the reconnect refetch) must stay a cancellation.
    if (signal?.aborted) throw error;
    // "Failed to fetch" or the timeout: the request never got an answer.
    throw new MembershipTransientError(error instanceof Error ? error.message : String(error));
  }
  if (response.ok) return readMembershipSuccess(response);
  if (TRANSIENT_PROXY_STATUSES.has(response.status)) {
    // A proxy error page is not JSON; the status alone says "try again".
    throw new MembershipTransientError(
      await readMembershipError(response, 'Pipeline membership is temporarily unavailable'),
      parseRetryAfterMs(response),
    );
  }
  throw new Error(await readMembershipError(response));
}

/**
 * PAN-2972 — operator-initiated retry. A cold snapshot can only be healed by a
 * re-gather, so the retry button POSTs to the refresh route instead of
 * re-reading the same cold snapshot.
 */
export async function refreshProjectPipelineMembership(projectKey: string): Promise<true> {
  const response = await fetch(
    `/api/pipeline/membership/refresh?project=${encodeURIComponent(projectKey)}`,
    { method: 'POST', headers: await dashboardMutationJsonHeaders() },
  );
  if (response.ok) return readMembershipSuccess(response);
  throw new Error(await readMembershipError(response));
}

async function readMembershipError(
  response: Response,
  fallback = 'Pipeline membership could not be loaded',
): Promise<string> {
  let message = fallback;
  try {
    const body = await response.json() as { error?: unknown };
    if (typeof body.error === 'string') message = body.error;
  } catch {
    // Keep the operator-facing fallback when the server returns a non-JSON error.
  }
  return message;
}

interface ResourceScanBody {
  projects: Record<string, { state: 'waiting' | 'failed' | 'ready'; keptAt?: string; deferred?: boolean; asleep?: boolean; nextTryAt?: string }>;
}

/** The `queryFn` of `['command-deck-projects']`; TanStack passes `client`. */
export async function fetchProjects({ client }: { client: QueryClient }): Promise<ProjectData[]> {
  // PAN-3527: bounded like every other deck fetch. A request hung against a
  // restarting server would otherwise pin the query in its first load, and
  // every later poll or invalidation joins the hung promise.
  const [issuesRes, registered] = await Promise.all([
    fetchWithTimeout('/api/issues/resource-allocated?scan=1&kept=1'),
    // PAN-7369: joins the page's own read when it is under way. staleTime stays 0,
    // so a project added since the last answer is never missing here.
    client.fetchQuery<RegisteredProjectLite[]>({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 0 }),
  ]);
  if (!issuesRes.ok) throw new Error('Failed to fetch resource-allocated issues');

  // PAN-7251: a server without the scan state answers the plain list.
  const body = await issuesRes.json() as ProjectFeature[] | { issues: ProjectFeature[]; scan?: ResourceScanBody };
  const issues = Array.isArray(body) ? body : body.issues;
  const scans = Array.isArray(body) ? undefined : body.scan?.projects;

  // Start with projects that have qualifying issues
  const projectMap = new Map(groupProjects(issues).map(p => [p.name, p]));

  // Preserve stable keys when registered projects already have grouped issues.
  for (const proj of registered) {
    const name = projectDeckKey(proj);
    const existing = projectMap.get(name);
    const { state, keptAt, deferred, asleep, nextTryAt } = scans?.[proj.key] ?? {};
    const waiting = asleep ? 'asleep' as const : deferred ? 'deferred' as const : 'waiting' as const;
    const scan = state === 'waiting' || state === 'failed' ? { scan: state === 'waiting' ? waiting : state, ...(keptAt ? { keptAt } : {}), ...(nextTryAt ? { nextTryAt } : {}) } : {};
    const repos = { githubRepo: proj.githubRepo ?? null, gitlabRepo: proj.gitlabRepo ?? null, owner: proj.owner ?? null, issuePrefixes: issuePrefixesOf(proj), ...scan };
    projectMap.set(name, existing
      ? { ...existing, key: proj.key, path: proj.path, ...repos }
      : { key: proj.key, name, path: proj.path, ...repos, features: [] });
  }

  return [...projectMap.values()].sort((a, b) => a.name.localeCompare(b.name));
}
