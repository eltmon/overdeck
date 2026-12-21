/**
 * `GET` and `POST /api/issues/:id/members` (PAN-6944): the registered member
 * projects of an issue that spans projects.
 *
 * GET (`read:state`) returns the pinned home and public member data: key,
 * branch, default and target branch, base commit, the member worktree's
 * current head, its record state and the PR URL the merge set records. It also
 * returns `capability.registeredMembers` (the host flag), so the dashboard can
 * hide attach controls. An ordinary issue (no membership record) returns
 * `members: []`. GET never calls the attach door, so it works with the flag
 * off. A corrupt or inconsistent record answers 409 with the repair message.
 *
 * POST (`operate`) attaches registered projects through the one attach door,
 * `attachIssueMembers`. Body: `{ projects: string[], dryRun?: boolean,
 * intent?: 'attach' | 'create' | 'remove' }`. Attach and create call the same
 * door, which needs the home workspace except in a dry run.
 *
 * `intent: 'remove'` (`pan workspace remove-repo <id> --project <key>`) is
 * operator only: after the caller policy every other caller gets 403, then a
 * body that is not exactly one registered key (or that sets `dryRun`) is 400,
 * and `detachIssueMember` decides the rest; its refusals are 409. It does not
 * need the flag, because removing an accidental member is maintenance.
 *
 * The attach status is decided before the door runs, in this order:
 *   1. the caller policy (`membersMutationCaller`): 401 without a credential,
 *      403 for every agent token that is not an allowed caller;
 *   2. the body: an unsafe or unregistered key is 400;
 *   3. project access for the home and every key: 403;
 *   4. the `OVERDECK_REGISTERED_MEMBERS` flag: 409 naming the flag;
 *   5. the door, given the same `authorize` so it revalidates: a refusal it
 *      raises (`MemberAttachError`, `IncompleteMembershipError`) is 409.
 * So no refusal in steps 1 to 4 reaches the door or creates a worktree.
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
import {
  IncompleteMembershipError,
  isSafeMemberKey,
  REGISTERED_MEMBERS_FLAG,
  registeredMembersEnabled,
  resolveIssueHome,
  resolveIssueMembers,
  type IssueMemberState,
  type ResolvedIssueMember,
} from '../../../lib/workspace-manager/issue-members.js';
import { attachIssueMembers, detachIssueMember, homeWorkspacePath, MemberAttachError, type DetachBooks, type DetachResult } from '../../../lib/workspace-manager/member-attach.js';
import { activeOrderBookIndex } from '../../../lib/cloister/flywheel.js';
import { setItemRequirements } from '../../../lib/orders/writer.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnsafeDashboardMutationRequest, resolveRequestCredential, type DashboardCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const execFileAsync = promisify(execFile);

/** One member as GET returns it. */
export interface IssueMemberView {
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
}

export interface IssueMembersView {
  issueId: string;
  home: string | null;
  capability: { registeredMembers: boolean };
  members: IssueMemberView[];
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
  detach(issueId: string, key: string, options: { caller: 'operator' }): Promise<DetachResult>;
  /** The issue of an agent, or of a conversation, a token speaks for. */
  callerIssue(agentId: string, agentKind: 'agent' | 'conversation'): string | null;
  conversationProject(name: string): string | null;
  /** Keys running order-book items of `issueId` list in `memberProjects`. */
  bookMemberKeys(homeConfig: ProjectConfig, issueId: string): ReadonlySet<string>;
  flagEnabled(): boolean;
}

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
  detach: (issueId, key, options) => detachIssueMember(issueId, key, { ...options, books: currentOrderBooks }),
  callerIssue: (agentId, agentKind) => (agentKind === 'agent'
    ? getAgentState(agentId)?.issueId || null
    : getConversationByName(agentId)?.issueId ?? null),
  conversationProject: (name) => getConversationByName(name)?.projectKey ?? null,
  bookMemberKeys: runningBookMemberKeys,
  flagEnabled: registeredMembersEnabled,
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
  if (error instanceof MemberAttachError) return jsonResponse({ error: error.message, key: error.key }, { status: 409 });
  if (error instanceof IncompleteMembershipError) return jsonResponse({ error: error.message }, { status: 409 });
  return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
}

/** The GET body. Throws `IncompleteMembershipError` on a corrupt record. */
export async function issueMembersView(issueId: string, deps: IssueMembersRouteDeps = defaultDeps): Promise<IssueMembersView> {
  const capability = { registeredMembers: deps.flagEnabled() };
  const resolved = deps.resolveMembers(issueId);
  if (resolved === null) {
    let home: string | null = null;
    try { home = deps.resolveHome(issueId).key; } catch { /* an issue no project owns has no home */ }
    return { issueId, home, capability, members: [] };
  }
  const home = resolved.find((member) => member.isHome) ?? resolved[0]!;
  const homeWs = homeWorkspacePath(home.config, issueId);
  const prs = new Map((deps.mergeSet(issueId)?.repos ?? []).map((repo) => [repo.repoKey, repo.artifactUrl ?? null] as const));
  const branch = `feature/${issueId.toLowerCase()}`;
  const members = await Promise.all(resolved.map(async (member): Promise<IssueMemberView> => {
    const path = member.isHome ? homeWs : memberWorktreePath(homeWs, member.key, issueId);
    return {
      key: member.key,
      isHome: member.isHome,
      path,
      branch,
      defaultBranch: member.entry.defaultBranch,
      targetBranch: member.entry.targetBranch,
      baseSha: member.entry.baseSha ?? null,
      head: await deps.readHead(issueId, member.key, path),
      state: member.entry.state,
      prUrl: prs.get(member.key) ?? null,
    };
  }));
  return { issueId, home: home.key, capability, members };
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

  const keys = stringList(body?.['projects']);
  if (body === null || keys === null || keys.length === 0) {
    return jsonResponse({ error: 'Body must be JSON with projects: a non-empty array of registered project keys' }, { status: 400 });
  }
  const intent = body['intent'] ?? 'attach';
  if (intent !== 'attach' && intent !== 'create') {
    return jsonResponse({ error: 'intent must be attach, create or remove' }, { status: 400 });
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

  if (!deps.flagEnabled()) {
    return jsonResponse({ error: `Attaching member projects needs ${REGISTERED_MEMBERS_FLAG}=1 on this host`, code: 'registered-members-disabled', flag: REGISTERED_MEMBERS_FLAG }, { status: 409 });
  }

  try {
    const result = await deps.attach(issueId, keys, {
      dryRun: body['dryRun'] === true,
      authorize: (key) => callerMayUse(caller, key, home, issueId, deps),
    });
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
    return jsonResponse(await deps.detach(issueId, key, { caller: 'operator' }));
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
      return yield* Effect.promise(() => issueMembersView(issueId, deps).then((view) => jsonResponse(view), refusalOf));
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
