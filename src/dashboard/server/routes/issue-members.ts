/**
 * `GET` and `POST /api/issues/:id/members` (PAN-6944): the registered member
 * projects of an issue that spans projects.
 *
 * GET (`read:state`) returns the pinned home and public member data: key,
 * branch, default and target branch, base commit, the member worktree's
 * current head, its record state and the PR URL the merge set records. An
 * ordinary issue (no membership record) returns `members: []`. GET never
 * calls the attach door. A corrupt or inconsistent record answers 409 with
 * the repair message.
 *
 * With the status readers (production always has them) each member row also
 * carries `repo` (the member's registered checkout, the one value the UI may
 * pass to `GET /api/diffs/compare`), `comparison`, `pr`, `merge` and
 * `blockers`, and the issue carries `landedCount`, `requiredCount` and
 * issue-level `blockers`; see `issue-members-status.ts` for how each is read
 * and when the client refetches. The optional `?repo=<path>` query computes
 * the comparison for that one member only, and must equal a member's
 * registered checkout exactly: any other path, including one inside a member
 * root, is 400 before any git process starts.
 *
 * POST (`operate`) attaches registered projects through the one attach door,
 * `attachIssueMembers`. Body: `{ projects: string[], dryRun?: boolean,
 * intent?: 'attach' | 'create' | 'remove' }`. Attach and create call the same
 * door, which needs the home workspace except in a dry run.
 *
 * `intent: 'adopt'` (PAN-6983) adopts PRs that already exist, on any branch,
 * through the one adopt door, `adoptIssueMemberPrs`. Body: `{ intent: 'adopt',
 * picks: [{ project, pr }], dryRun?: boolean }`. Only the operator, or a
 * project-bound conversation of the issue's home, may adopt: the Flywheel and
 * every isolated agent token get 403. A malformed pick or an unregistered key
 * is 400; the door's refusals (one PR per project, the home rule, a running
 * work agent, a PR that fails its checks) are 409.
 *
 * `intent: 'remove'` (`pan workspace remove-repo <id> --project <key>`) is
 * operator only: after the caller policy every other caller gets 403, then a
 * body that is not exactly one registered key (or that sets `dryRun`) is 400,
 * and `detachIssueMember` decides the rest; its refusals are 409.
 *
 * The attach status is decided before the door runs, in this order:
 *   1. the caller policy (`membersMutationCaller`): 401 without a credential,
 *      403 for every agent token that is not an allowed caller;
 *   2. the body: an unsafe or unregistered key is 400;
 *   3. project access for the home and every key: 403;
 *   4. the door, given the same `authorize` so it revalidates: a refusal it
 *      raises (`MemberAttachError`, `IncompleteMembershipError`) is 409.
 * So no refusal in steps 1 to 3 reaches the door or creates a worktree. A
 * completed attach (not a dry run) or remove schedules the issue's
 * derived-state refresh, which the client watches to refetch this GET.
 *
 * Who may attach: the operator (root credentials, a paired device or phone, an
 * operator machine link) for any registered project; a project-bound
 * conversation token only when its project is the issue's home; the Flywheel
 * only for the keys a running order book item of this issue lists in
 * `memberProjects` (books of the home's plan home). Every other token, and
 * every isolated agent token whether or not isolation is switched on, is
 * refused. An isolated agent may GET its own issue only; while isolation is on,
 * `isolated-agent-fence.ts` lets that one read through and fences the POST.
 */
import { execFile } from 'node:child_process';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import { promisify } from 'node:util';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import { isIsolatedAgentCredential } from '../../../lib/agent-isolation/config.js';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { workspaceRootGitEnv } from '../../../lib/git/trusted-git-env.js';
import { parseIssueId } from '../../../lib/issue-id.js';
import { getMergeSet, type MergeSet } from '../../../lib/merge-set.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { listBooks } from '../../../lib/orders/resolver.js';
import { getProjectPanPaths } from '../../../lib/pan-dir/paths.js';
import { memberWorktreePath } from '../../../lib/project-repos.js';
import { getProjectSync, type ProjectConfig } from '../../../lib/projects.js';
import { resolveTrackerType } from '../../../lib/tracker-utils.js';
import { ticketTracker, WORKFLOW_TRACKERS } from '../../../lib/tracker/ticket-status-owner.js';
import { statusOwnerTracker } from '../../../lib/tracker/status-owner.js';
import {
  IncompleteMembershipError,
  isSafeMemberKey,
  memberSourceBranch,
  resolveIssueHome,
  resolveIssueMembers,
  type IssueMemberState,
  type ResolvedIssueMember,
} from '../../../lib/workspace-manager/issue-members.js';
import { attachIssueMembers, detachIssueMember, homeWorkspacePath, MemberAttachError, type DetachBooks, type DetachResult } from '../../../lib/workspace-manager/member-attach.js';
import { adoptIssueMemberPrs, type AdoptPick } from '../../../lib/workspace-manager/member-adopt.js';
import { activeOrderBookIndex } from '../../../lib/cloister/flywheel.js';
import { setItemRequirements } from '../../../lib/orders/writer.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnsafeDashboardMutationRequest, resolveRequestCredential, type DashboardCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { defaultMemberStatusReaders, issueMemberStatus, type MemberBlocker, type MemberStatusFields, type MemberStatusReaders } from './issue-members-status.js';

const execFileAsync = promisify(execFile);

/** One member as GET returns it; the status fields are present when the route has status readers. */
export interface IssueMemberView extends Partial<MemberStatusFields> {
  key: string;
  isHome: boolean;
  path: string;
  branch: string;
  defaultBranch: string;
  targetBranch: string;
  baseSha: string | null;
  /** The member worktree's `HEAD`, or null when it cannot be read through its trusted git environment. */
  head: string | null;
  state: IssueMemberState;
  prUrl: string | null;
  /** PAN-6979: true when the member is an existing PR adopted on its own branch (PAN-6983). */
  adopted: boolean;
}

export interface IssueMembersView {
  issueId: string;
  home: string | null;
  members: IssueMemberView[];
  landedCount?: number;
  requiredCount?: number;
  blockers?: MemberBlocker[];
  /**
   * PAN-6979: true when the ticket was gathered from existing PRs and its
   * tracker (Jira, Linear, Rally) runs its own workflow, so Overdeck writes no
   * status for it (`trackerOwnsTicketStatus`). The page then shows the
   * tracker's status beside the merge facts and promises no close.
   */
  trackerOwnsStatus?: boolean;
}

/** Who is asking to attach, as far as this route is concerned. */
export type MembersCaller =
  | { kind: 'operator' }
  | { kind: 'conversation'; projectKey: string | null }
  | { kind: 'flywheel' }
  | { kind: 'refused'; status: 401 | 403; reason: string };

export interface IssueMembersRouteDeps {
  credential(request: HttpServerRequest.HttpServerRequest): DashboardCredential | null;
  rejectMutation(request: HttpServerRequest.HttpServerRequest): HttpServerResponse.HttpServerResponse | null;
  projectConfig(key: string): ProjectConfig | null;
  resolveHome(issueId: string): { key: string; config: ProjectConfig };
  resolveMembers(issueId: string): ResolvedIssueMember[] | null;
  mergeSet(issueId: string): MergeSet | null;
  readHead(issueId: string, key: string, dir: string): Promise<string | null>;
  attach: typeof attachIssueMembers;
  adopt: typeof adoptIssueMemberPrs;
  detach(issueId: string, key: string, options: { caller: 'operator' }): Promise<DetachResult>;
  /** The issue of an agent, or of a conversation, a token speaks for. */
  callerIssue(agentId: string, agentKind: 'agent' | 'conversation'): string | null;
  conversationProject(name: string): string | null;
  /** Keys running order-book items of `issueId` list in `memberProjects`. */
  bookMemberKeys(homeConfig: ProjectConfig, issueId: string): ReadonlySet<string>;
  /** The live status reads; without them GET returns the record fields only. */
  status?: MemberStatusReaders;
  /** Schedule the issue's derived-state refresh after a completed attach or remove. */
  refresh?(issueId: string): void;
}

/** A `?repo=` that names no member's registered checkout. */
export class MemberRepoNotAllowedError extends Error {}

async function readMemberHead(issueId: string, key: string, dir: string): Promise<string | null> {
  try {
    const env = await workspaceRootGitEnv(issueId, { repoKey: key, dir });
    return (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir, env, encoding: 'utf8' })).stdout.trim() || null;
  } catch {
    return null;
  }
}

function runningBookMemberKeys(homeConfig: ProjectConfig, issueId: string): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const book of listBooks(getProjectPanPaths(homeConfig.path).panDir)) {
    if (book.status !== 'running') continue;
    for (const item of book.items) {
      if (item.issue.toUpperCase() === issueId) for (const key of item.memberProjects ?? []) keys.add(key);
    }
  }
  return keys;
}

/** The current order books every registered project owns, for a detach to correct. */
const currentOrderBooks: DetachBooks = {
  entries: async (issueId) => {
    const index = await activeOrderBookIndex();
    return { entries: index.byIssue.get(issueId) ?? [], unreadable: index.unreadable };
  },
  setMemberProjects: (panDir, bookId, issueId, memberProjects) => setItemRequirements(panDir, bookId, issueId, { memberProjects }),
};

const defaultDeps: IssueMembersRouteDeps = {
  credential: resolveRequestCredential,
  rejectMutation: (request) => rejectUnsafeDashboardMutationRequest(request),
  projectConfig: (key) => getProjectSync(key),
  resolveHome: resolveIssueHome,
  resolveMembers: resolveIssueMembers,
  mergeSet: getMergeSet,
  readHead: readMemberHead,
  attach: attachIssueMembers,
  adopt: adoptIssueMemberPrs,
  detach: (issueId, key, options) => detachIssueMember(issueId, key, { ...options, books: currentOrderBooks }),
  callerIssue: (agentId, agentKind) => (agentKind === 'agent'
    ? getAgentState(agentId)?.issueId || null
    : getConversationByName(agentId)?.issueId ?? null),
  conversationProject: (name) => getConversationByName(name)?.projectKey ?? null,
  bookMemberKeys: runningBookMemberKeys,
  status: defaultMemberStatusReaders,
  refresh: (issueId) => {
    // Loaded lazily: the refresh service pulls in the issue service, which this route's tests do not need.
    void import('../services/issue-pr-refresh.js')
      .then(({ refreshIssuePullRequestStateNow }) => refreshIssuePullRequestStateNow(issueId))
      .catch((error: unknown) => console.warn(`[issue-members] ${issueId}: refresh failed:`, error));
  },
};

/** The caller policy for POST (see the module header). Fails closed for any credential it does not name. */
export function membersMutationCaller(credential: DashboardCredential | null, deps: Pick<IssueMembersRouteDeps, 'conversationProject'> = defaultDeps): MembersCaller {
  if (credential === null) return { kind: 'refused', status: 401, reason: 'unauthorized' };
  switch (credential.kind) {
    case 'internal-token':
    case 'root-session':
    case 'device':
    case 'phone':
      return { kind: 'operator' };
    case 'machine':
      return credential.access === 'operator'
        ? { kind: 'operator' }
        : { kind: 'refused', status: 403, reason: 'an agent-fenced machine link cannot attach member projects' };
    case 'token':
      if (isIsolatedAgentCredential(credential)) {
        return { kind: 'refused', status: 403, reason: 'an agent token cannot attach member projects; ask the operator or the home project conversation' };
      }
      if (credential.role === 'flywheel') return { kind: 'flywheel' };
      if (credential.role === 'conversation' && credential.agentKind === 'conversation' && credential.agentId) {
        return { kind: 'conversation', projectKey: deps.conversationProject(credential.agentId) };
      }
      return { kind: 'refused', status: 403, reason: 'this token cannot attach member projects' };
    default:
      return { kind: 'refused', status: 403, reason: `a ${credential.kind} credential cannot attach member projects` };
  }
}

/** Whether `caller` may use project `key` for an attach to `issueId` whose home is `home`. */
function callerMayUse(caller: MembersCaller, key: string, home: { key: string; config: ProjectConfig }, issueId: string, deps: IssueMembersRouteDeps): boolean {
  if (caller.kind === 'operator') return true;
  if (caller.kind === 'conversation') return caller.projectKey === home.key;
  if (caller.kind === 'flywheel') return key === home.key || deps.bookMemberKeys(home.config, issueId).has(key);
  return false;
}

function refusalOf(error: unknown): HttpServerResponse.HttpServerResponse {
  if (error instanceof MemberRepoNotAllowedError) return jsonResponse({ error: error.message }, { status: 400 });
  if (error instanceof MemberAttachError) return jsonResponse({ error: error.message, key: error.key }, { status: 409 });
  if (error instanceof IncompleteMembershipError) return jsonResponse({ error: error.message }, { status: 409 });
  return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
}

/** The member key whose registered checkout is exactly `repo`; throws {@link MemberRepoNotAllowedError} otherwise. */
function memberForRepo(issueId: string, repo: string, members: readonly ResolvedIssueMember[]): string {
  const wanted = isAbsolute(repo) ? resolvePath(repo) : null;
  const match = wanted === null ? undefined : members.find((member) => resolvePath(member.checkout) === wanted);
  if (!match) throw new MemberRepoNotAllowedError(`repo is not the registered checkout of a member project of ${issueId}`);
  return match.key;
}

/**
 * The GET body. Throws `IncompleteMembershipError` on a corrupt record and
 * {@link MemberRepoNotAllowedError} for a `repo` outside the member checkouts.
 */
export async function issueMembersView(issueId: string, deps: IssueMembersRouteDeps = defaultDeps, options: { repo?: string } = {}): Promise<IssueMembersView> {
  const resolved = deps.resolveMembers(issueId);
  if (options.repo !== undefined) memberForRepo(issueId, options.repo, resolved ?? []);
  if (resolved === null) {
    let home: string | null = null;
    // PAN-7108: the project's own status_owner: tracker setting still applies
    // here, so the workspace page never promises a close the setting forbids.
    let trackerOwnsStatus = false;
    try {
      const resolvedHome = deps.resolveHome(issueId);
      home = resolvedHome.key;
      trackerOwnsStatus = resolvedHome.config.status_owner === 'tracker' && statusOwnerTracker(resolveTrackerType(issueId)) !== null;
    } catch { /* an issue no project owns has no home */ }
    return { issueId, home, members: [], trackerOwnsStatus };
  }
  const home = resolved.find((member) => member.isHome) ?? resolved[0]!;
  const homeWs = homeWorkspacePath(home.config, issueId);
  const mergeSet = deps.mergeSet(issueId);
  const prs = new Map((mergeSet?.repos ?? []).map((repo) => [repo.repoKey, repo.artifactUrl ?? null] as const));
  const members = await Promise.all(resolved.map(async (member): Promise<IssueMemberView> => {
    const path = member.isHome ? homeWs : memberWorktreePath(homeWs, member.key, issueId);
    return {
      key: member.key,
      isHome: member.isHome,
      path,
      branch: memberSourceBranch(issueId, member.entry),
      defaultBranch: member.entry.defaultBranch,
      targetBranch: member.entry.targetBranch,
      baseSha: member.entry.baseSha ?? null,
      head: await deps.readHead(issueId, member.key, path),
      state: member.entry.state,
      prUrl: prs.get(member.key) ?? null,
      adopted: member.entry.adopted !== undefined,
    };
  }));
  if (!deps.status) return { issueId, home: home.key, members };

  const status = await issueMemberStatus({
    issueId,
    members: resolved,
    heads: new Map(members.map((member) => [member.key, member.head] as const)),
    homeWorkspace: homeWs,
    mergeSet,
    ...(options.repo !== undefined ? { compareOnly: memberForRepo(issueId, options.repo, resolved) } : {}),
  }, deps.status);
  return {
    issueId,
    home: home.key,
    landedCount: status.landedCount,
    requiredCount: status.requiredCount,
    blockers: status.blockers,
    // PAN-7108/PAN-6979: one rule (trackerOwnsStatus's own OR, mirrored here over
    // the members this route already resolved rather than a second tracker read) —
    // true for a gathered ticket on these trackers, or when the project opted in
    // with status_owner: tracker.
    trackerOwnsStatus: (members.some((member) => member.adopted) && WORKFLOW_TRACKERS.includes(ticketTracker(issueId)))
      || (home.config.status_owner === 'tracker' && statusOwnerTracker(resolveTrackerType(issueId)) !== null),
    members: members.map((member) => ({ ...member, ...status.members.get(member.key) })),
  };
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value as string[] : null;
}

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    const parsed = text ? JSON.parse(text) as unknown : {};
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
});

/** The POST outcome, with every refusal decided before the door (see the module header). */
export async function postIssueMembers(
  issueId: string,
  credential: DashboardCredential | null,
  body: Record<string, unknown> | null,
  deps: IssueMembersRouteDeps = defaultDeps,
): Promise<HttpServerResponse.HttpServerResponse> {
  const caller = membersMutationCaller(credential, deps);
  if (caller.kind === 'refused') return jsonResponse({ error: caller.reason }, { status: caller.status });
  if (body?.['intent'] === 'remove') return postRemoveMember(issueId, caller, body, deps);
  if (body?.['intent'] === 'adopt') return postAdoptMembers(issueId, caller, body, deps);

  const keys = stringList(body?.['projects']);
  if (body === null || keys === null || keys.length === 0) {
    return jsonResponse({ error: 'Body must be JSON with projects: a non-empty array of registered project keys' }, { status: 400 });
  }
  const intent = body['intent'] ?? 'attach';
  if (intent !== 'attach' && intent !== 'create') {
    return jsonResponse({ error: 'intent must be attach, create, adopt or remove' }, { status: 400 });
  }
  if (body['dryRun'] !== undefined && typeof body['dryRun'] !== 'boolean') {
    return jsonResponse({ error: 'dryRun must be a boolean' }, { status: 400 });
  }
  for (const key of keys) {
    if (!isSafeMemberKey(key) || deps.projectConfig(key) === null) {
      return jsonResponse({ error: `${JSON.stringify(key)} is not a registered project key`, key }, { status: 400 });
    }
  }

  let home: { key: string; config: ProjectConfig };
  try { home = deps.resolveHome(issueId); } catch (error) { return refusalOf(error); }
  for (const key of [home.key, ...keys]) {
    if (!callerMayUse(caller, key, home, issueId, deps)) {
      return jsonResponse({ error: `the caller has no permission for project ${key}`, key }, { status: 403 });
    }
  }

  try {
    const result = await deps.attach(issueId, keys, {
      dryRun: body['dryRun'] === true,
      authorize: (key) => callerMayUse(caller, key, home, issueId, deps),
    });
    if (body['dryRun'] !== true) deps.refresh?.(issueId);
    return jsonResponse(result);
  } catch (error) {
    return refusalOf(error);
  }
}

function adoptPicks(value: unknown): AdoptPick[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const picks: AdoptPick[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const { project, pr } = entry as Record<string, unknown>;
    if (typeof project !== 'string' || typeof pr !== 'number' || !Number.isInteger(pr) || pr <= 0) return null;
    picks.push({ project, pr });
  }
  return picks;
}

/** `intent: 'adopt'` (PAN-6983): the operator or the home's conversation only (see the module header). */
async function postAdoptMembers(
  issueId: string,
  caller: MembersCaller,
  body: Record<string, unknown>,
  deps: IssueMembersRouteDeps,
): Promise<HttpServerResponse.HttpServerResponse> {
  if (caller.kind === 'flywheel') {
    return jsonResponse({ error: 'the Flywheel cannot adopt PRs; ask the operator or the home project conversation' }, { status: 403 });
  }
  const picks = adoptPicks(body['picks']);
  if (picks === null) {
    return jsonResponse({ error: 'adopt takes picks: a non-empty array of { project, pr } with a registered project key and a PR number' }, { status: 400 });
  }
  if (body['dryRun'] !== undefined && typeof body['dryRun'] !== 'boolean') {
    return jsonResponse({ error: 'dryRun must be a boolean' }, { status: 400 });
  }
  for (const { project } of picks) {
    if (!isSafeMemberKey(project) || deps.projectConfig(project) === null) {
      return jsonResponse({ error: `${JSON.stringify(project)} is not a registered project key`, key: project }, { status: 400 });
    }
  }
  let home: { key: string; config: ProjectConfig };
  try { home = deps.resolveHome(issueId); } catch (error) { return refusalOf(error); }
  for (const key of [home.key, ...picks.map((pick) => pick.project)]) {
    if (!callerMayUse(caller, key, home, issueId, deps)) {
      return jsonResponse({ error: `the caller has no permission for project ${key}`, key }, { status: 403 });
    }
  }
  try {
    const result = await deps.adopt(issueId, picks, {
      dryRun: body['dryRun'] === true,
      authorize: (key) => callerMayUse(caller, key, home, issueId, deps),
    });
    if (body['dryRun'] !== true) deps.refresh?.(issueId);
    return jsonResponse(result);
  } catch (error) {
    return refusalOf(error);
  }
}

/** `intent: 'remove'`: operator only, exactly one registered key, no dry run (see the module header). */
async function postRemoveMember(
  issueId: string,
  caller: MembersCaller,
  body: Record<string, unknown>,
  deps: IssueMembersRouteDeps,
): Promise<HttpServerResponse.HttpServerResponse> {
  if (caller.kind !== 'operator') return jsonResponse({ error: 'only the operator can remove a member project' }, { status: 403 });
  const keys = stringList(body['projects']);
  if (keys === null || keys.length !== 1) {
    return jsonResponse({ error: 'remove takes projects: exactly one registered project key' }, { status: 400 });
  }
  if (body['dryRun'] !== undefined) return jsonResponse({ error: 'remove has no dry run' }, { status: 400 });
  const key = keys[0]!;
  if (!isSafeMemberKey(key) || deps.projectConfig(key) === null) {
    return jsonResponse({ error: `${JSON.stringify(key)} is not a registered project key`, key }, { status: 400 });
  }
  try {
    const result = await deps.detach(issueId, key, { caller: 'operator' });
    deps.refresh?.(issueId);
    return jsonResponse(result);
  } catch (error) {
    return refusalOf(error);
  }
}

function invalidIssueId(id: string): boolean {
  return parseIssueId(id) === null;
}

/** The route layer over `deps`; production uses {@link issueMembersRouteLayer}. */
export function createIssueMembersRouteLayer(deps: IssueMembersRouteDeps = defaultDeps) {
  const getRoute = HttpRouter.add(
    'GET',
    '/api/issues/:id/members',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const id = (yield* HttpRouter.params)['id'] ?? '';
      if (invalidIssueId(id)) return jsonResponse({ error: 'Invalid issue ID' }, { status: 400 });
      const issueId = id.toUpperCase();
      const credential = deps.credential(request);
      // An isolated agent reads its own issue only, whether or not isolation is switched on.
      if (credential?.kind === 'token' && isIsolatedAgentCredential(credential)) {
        const own = deps.callerIssue(credential.agentId!, credential.agentKind!);
        if (own?.toUpperCase() !== issueId) return jsonResponse({ error: 'an agent token may read the members of its own issue only' }, { status: 403 });
      }
      const repo = new URL(request.url, 'http://localhost').searchParams.get('repo');
      return yield* Effect.promise(() => issueMembersView(issueId, deps, repo === null ? {} : { repo }).then((view) => jsonResponse(view), refusalOf));
    })),
  );

  const postRoute = HttpRouter.add(
    'POST',
    '/api/issues/:id/members',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const rejected = deps.rejectMutation(request);
      if (rejected) return rejected;
      const id = (yield* HttpRouter.params)['id'] ?? '';
      if (invalidIssueId(id)) return jsonResponse({ error: 'Invalid issue ID' }, { status: 400 });
      const body = yield* readJsonBody;
      const credential = deps.credential(request);
      return yield* Effect.promise(() => postIssueMembers(id.toUpperCase(), credential, body, deps));
    })),
  );

  return Layer.mergeAll(getRoute, postRoute);
}

export const issueMembersRouteLayer = createIssueMembersRouteLayer();
