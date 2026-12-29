/**
 * The Rally delegation handler (PAN-6509 WI-6 and WI-7, FR-1, FR-2, FR-3, NFR-1).
 *
 * Rally commands are read, not received (D-1): `rally-delegation-service.ts` reads new discussion
 * posts with the operator's API key and passes each one to `receiveRallyPost`, which turns one post
 * into at most one start and one reply:
 *
 * 1. Only a post whose plain text begins with `@overdeck` is a command (`parseRallyCommand`, D-4).
 *    Posts written before delegation was turned on, older than 24 hours, without an author or an
 *    artifact, written by Overdeck itself (D-10), or already claimed in the ledger are ignored with
 *    no Rally call and no write.
 * 2. The post's artifact is pinned by ObjectID and exact FormattedID (D-8). An ambiguous or deleted
 *    artifact is logged and dropped: there is no safe place to answer.
 * 3. Rally must prove the author: `ConversationPost.User` must be read-only (D-3).
 * 4. The machine builds envelope v2 with a fresh UUID, decodes it with `decodeDelegation` and claims
 *    it in the shared `IntegrationLedgerStore` (D-2), so one post acts once. Only a proven author in
 *    `integrations.rally.allowed_users` gets the `start` capability (D-6); every other command is
 *    claimed with disposition `dashboard` and answered once with a link.
 * 5. The approval gate (PAN-7892) lets a start of the owner through. Any other one waits in "To approve",
 *    and one reply says so; after the owner's yes `rallyDoor` (`rally-delegation-service.ts`) runs it.
 * 6. `delegateRally` refuses or starts, resumes or joins the issue. An approval and a post can meet there,
 *    so the starts of one issue run one after the other, and one that is still launching counts as running.
 *
 * `delegateRally` checks, in order: an Overdeck project tracked in Rally owns the id and names a
 * `rally_project`; the artifact's Rally project is that project or a descendant (D-7); the pipeline
 * can carry Rally ids (D-9); the agent is not blocked. Then it opens or joins the issue's run and
 * launches `pan start <ID> --plan auto` or `pan resume <ID>`, or joins a running agent. It never
 * waits for the launched command: a follower posts a start failure later.
 *
 * Replies are HTML. They never carry post text, question text or a name other than the Overdeck
 * project (escaped), and no reply begins with `@overdeck`, so a reply read back is never a command.
 * Log lines are `[rally-delegation] <post id> <code>`: never text, names or keys (NFR-2).
 */
import { decodeDelegation, delegationKey, type DelegationEffect, type DelegationLedger } from '@overdeck/contracts';

import { issueIdFromBranch } from '../../../lib/overdeck/derived-issue-state.js';
import { isIssueOurs } from '../../../lib/projects/responsible.js';
import { rallyObjectId } from '../../../lib/tracker/rally-artifact.js';
import type { RallyArtifact, RallyArtifactResolution, RallyPost } from '../../../lib/tracker/rally-discussion.js';
import { issueIdFromWorkspacePath } from '../../../lib/xbrief/io.js';
import { parseXBriefFilename } from '../../../lib/xbrief/lifecycle.js';
import { type ApprovalGate, isPassed } from './approval-gate.js';
import { DeliveryQueue, InflightStarts, type LaunchedCommand, type WorkAgentAction } from './delegation-agents.js';
import type { rallyOwner } from './gate-owners.js';
import type { IntegrationLedgerStore } from './integration-ledger.js';
import { asOutsideRequest } from './outside-request.js';
import type { RallyDelegationStore } from './rally-delegations.js';

/** D-13: a post older than this is never acted on. */
export const RALLY_POST_MAX_AGE_MS = 24 * 3_600_000;

/** Promise port over `RallyDiscussions`; a failure rejects with `RallyPortError`. */
export class RallyPortError extends Error {
  constructor(readonly code: 'auth' | 'unavailable') {
    super(`Rally ${code === 'auth' ? 'refused the API key' : 'is unavailable'}`);
    this.name = 'RallyPortError';
  }
}

export interface RallyPort {
  listPosts(sinceMs: number): Promise<RallyPost[]>;
  resolveArtifact(ref: string): Promise<RallyArtifactResolution>;
  projectWithin(projectId: string, rootId: string): Promise<boolean>;
  authorIsServerSet(): Promise<boolean>;
  /** ObjectID of the user whose API key Overdeck uses; null when Rally does not say it. */
  currentUser(): Promise<string | null>;
  addPost(artifactRef: string, html: string): Promise<string>;
}

export interface RallyRequest {
  /** The Rally workspace ObjectID. */
  readonly workspaceId: string;
  readonly artifact: RallyArtifact;
  /** The author's Rally user ObjectID. */
  readonly actorId: string;
  /** The ObjectID of the post that asked; it becomes the run id. */
  readonly postId: string;
}

export type RallyRefusal = 'no_project' | 'no_home' | 'wrong_project' | 'pipeline_unavailable' | 'agent_blocked' | 'launch_failed';

export type RallyDelegation =
  | {
      readonly ok: true;
      readonly outcome: 'started' | 'resumed' | 'attached';
      readonly runRef: { readonly issueId: string; readonly runId: string; readonly projectKey: string };
      readonly projectName: string;
      readonly discussion: { readonly artifactRef: string; readonly objectId: string };
    }
  | { readonly ok: false; readonly reason: Exclude<RallyRefusal, 'no_home'> }
  | { readonly ok: false; readonly reason: 'no_home'; readonly message: string };

export interface ResolvedRallyProject {
  readonly projectKey: string;
  readonly projectName: string;
  readonly projectPath: string;
  /** The project's `rally_project` setting (`/project/67890`), or null. */
  readonly rallyProject: string | null;
}

/** The starts of this process. Lost on a dashboard restart. */
export class RallyRuntime {
  /** One chain per issue. */
  readonly starts = new DeliveryQueue();
  readonly inflight = new InflightStarts();
}

export interface RallyDelegationDeps {
  readonly gate: Pick<ApprovalGate, 'admit'>;
  readonly owner: typeof rallyOwner;
  readonly runtime: RallyRuntime;
  readonly port: RallyPort;
  readonly store: Pick<RallyDelegationStore, 'startRun' | 'run' | 'finishRun' | 'addOwnPost' | 'isOwnPost'>;
  readonly ledger: Pick<IntegrationLedgerStore, 'apply' | 'release' | 'snapshot'>;
  allowedUsers(): Promise<readonly string[]>;
  resolveProject(issueId: string): ResolvedRallyProject | null;
  /** PAN-7807: how to choose a project for a work item without a home, else null. */
  missingHome(issueId: string): string | null;
  trackerOf(issueId: string): string;
  pipelineReady(issueId: string): boolean;
  workAgentAction(issueId: string): Promise<WorkAgentAction>;
  launch(args: readonly string[], input: { readonly issueId: string; readonly cwd: string }): Promise<LaunchedCommand>;
  issueUrl(issueId: string): string;
  now(): number;
  newId(): string;
  log(line: string): void;
  /** Receives each completion follower, so a caller (or a test) can wait for it. */
  follow?(work: Promise<void>): void;
}

// ---------------------------------------------------------------------------------------------
// The command and the replies.

/**
 * A command is a post whose plain text begins with `@overdeck` (any case) followed by a space or the
 * end; `verb` is the next word in lower case, or '' (D-4). `@overdeckers` is not a command.
 */
export function parseRallyCommand(text: string): { verb: string } | null {
  const match = /^@overdeck(?:$|\s+(\S*))/i.exec(text.trim());
  if (match === null) return null;
  return { verb: (match[1] ?? '').replace(/[.,;:!?]+$/, '').toLowerCase() };
}

/** Escapes text for a Rally post's HTML. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** `<a href="…">Open US100 in Overdeck</a>`, escaped. */
export function rallyIssueLink(issueId: string, url: string): string {
  return `<a href="${escapeHtml(url)}">Open ${escapeHtml(issueId)} in Overdeck</a>`;
}

export type RallyReplyCase =
  | 'started'
  | 'resumed'
  | 'attached'
  | 'unsupported'
  | 'not_allowed'
  | 'identity_unproven'
  | RallyRefusal
  | 'start_failed';

/** The reply for one case (PRD “The handler” table). `detail` is the project's name for a start reply, and the message for `no_home`. */
export function rallyReplyText(kind: RallyReplyCase, issueId: string, url: string, detail = ''): string {
  const id = escapeHtml(issueId);
  const project = escapeHtml(detail);
  const link = rallyIssueLink(issueId, url);
  switch (kind) {
    case 'started':
      return `Overdeck started ${id} in ${project}. Updates appear here. ${link}`;
    case 'resumed':
      return `Overdeck resumed ${id} in ${project}. Updates appear here. ${link}`;
    case 'attached':
      return `Overdeck is already working on ${id} in ${project}. ${link}`;
    case 'unsupported':
      return `Overdeck only accepts "@overdeck start" here. Use Overdeck for anything else. ${link}`;
    case 'not_allowed':
      return `Overdeck did not start ${id}, because this Rally user may not start work on this machine. Someone with access can start it there. ${link}`;
    case 'identity_unproven':
      return `Overdeck did not start ${id}, because Rally does not confirm who wrote this post. Start it from the dashboard. ${link}`;
    case 'no_project':
    case 'wrong_project':
      return `Overdeck did not start ${id}, because no Overdeck project on this machine covers its Rally project.`;
    case 'no_home':
      return `Overdeck did not start ${id}. ${escapeHtml(detail)} ${link}`;
    case 'pipeline_unavailable':
      return `Overdeck did not start ${id}, because this version cannot run Rally work items yet. ${link}`;
    case 'agent_blocked':
      return `Overdeck did not start ${id}, because its agent needs attention first. ${link}`;
    case 'launch_failed':
    case 'start_failed':
      return `Overdeck could not start ${id}. ${link}`;
  }
}

/** What the owner reads for a start: the words of a post reach nobody. */
export function rallyStartText(issueId: string): string {
  return `Start ${issueId}.`;
}

/** The reply for a refusal. */
export function rallyRefusalText(refused: Extract<RallyDelegation, { ok: false }>, issueId: string, url: string): string {
  return rallyReplyText(refused.reason, issueId, url, refused.reason === 'no_home' ? refused.message : '');
}

/**
 * D-9: true only when the workspace, branch and spec-file lookups all carry `issueId`.
 */
export function rallyPipelineReady(issueId: string): boolean {
  const upper = issueId.toUpperCase();
  const lower = issueId.toLowerCase();
  return (
    issueIdFromWorkspacePath(`/workspaces/feature-${lower}`) === upper &&
    issueIdFromBranch(`feature/${lower}`) === upper &&
    parseXBriefFilename(`2026-01-01-${upper}-x.xbrief.json`)?.issueId === upper
  );
}

// ---------------------------------------------------------------------------------------------
// delegateRally: refuse, or start, resume or join one issue.

/** Posts `html` to `artifactRef` and records the post as Overdeck's own. Never throws; a failure is logged. */
export async function postReply(deps: RallyDelegationDeps, postId: string, artifactRef: string, html: string): Promise<boolean> {
  let id: string;
  try {
    id = await deps.port.addPost(artifactRef, html);
  } catch {
    deps.log(`[rally-delegation] ${postId} reply_failed`);
    return false;
  }
  await deps.store.addOwnPost(id).catch(() => deps.log(`[rally-delegation] ${postId} own_post_unrecorded`));
  return true;
}

/**
 * Start one Rally issue for a proven, allowed request. Every refusal returns before anything is
 * stored or launched. A port failure (`RallyPortError`) rejects, so the caller can release the claim.
 */
export function delegateRally(request: RallyRequest, deps: RallyDelegationDeps): Promise<RallyDelegation> {
  return new Promise((resolve, reject) => {
    void deps.runtime.starts.run(request.artifact.formattedId.toUpperCase(), () => delegateNow(request, deps).then(resolve, reject));
  });
}

async function delegateNow(request: RallyRequest, deps: RallyDelegationDeps): Promise<RallyDelegation> {
  const { artifact } = request;
  const id = artifact.formattedId.toUpperCase();
  const noHome = deps.trackerOf(id) === 'rally' ? deps.missingHome(id) : null;
  if (noHome !== null) return { ok: false, reason: 'no_home', message: noHome };
  const project = deps.resolveProject(id);
  const root = project?.rallyProject ? rallyObjectId(project.rallyProject) : null;
  if (project === null || root === null || deps.trackerOf(id) !== 'rally') return { ok: false, reason: 'no_project' };
  if (!(await deps.port.projectWithin(artifact.projectId, root))) return { ok: false, reason: 'wrong_project' };
  if (!deps.pipelineReady(id)) return { ok: false, reason: 'pipeline_unavailable' };
  const action = deps.runtime.inflight.get(id) ? 'running' : await deps.workAgentAction(id);
  if (action === 'blocked') return { ok: false, reason: 'agent_blocked' };

  const { run, joined } = await deps.store.startRun(
    {
      runId: request.postId,
      issueId: id,
      projectKey: project.projectKey,
      workspaceId: request.workspaceId,
      objectId: artifact.objectId,
      artifactRef: artifact.ref,
      requestedBy: request.actorId,
    },
    deps.now(),
  );
  const ok = (outcome: 'started' | 'resumed' | 'attached'): RallyDelegation => ({
    ok: true,
    outcome,
    runRef: { issueId: id, runId: run.runId, projectKey: project.projectKey },
    projectName: project.projectName,
    discussion: { artifactRef: run.artifactRef, objectId: run.objectId },
  });
  if (action === 'running') return ok('attached');

  const resume = action === 'resume';
  let launched: LaunchedCommand;
  try {
    launched = await deps.launch(resume ? ['resume', id] : ['start', id, '--plan', 'auto'], { issueId: id, cwd: project.projectPath });
  } catch {
    // Only a run this call opened is finished; a joined run belongs to an earlier start.
    if (!joined) await deps.store.finishRun(id, run.runId, deps.now()).catch(() => undefined);
    return { ok: false, reason: 'launch_failed' };
  }
  deps.runtime.inflight.track(id, launched.completion);
  const follower = launched.completion.then(
    () => undefined,
    async () => {
      const current = await deps.store.run(id);
      if (current?.state !== 'active' || current.runId !== run.runId) return;
      await deps.store.finishRun(id, run.runId, deps.now());
      deps.log(`[rally-delegation] ${request.postId} start_failed`);
      await postReply(deps, request.postId, run.artifactRef, rallyReplyText('start_failed', id, deps.issueUrl(id)));
    },
  );
  deps.follow?.(follower.catch(() => deps.log(`[rally-delegation] ${request.postId} follower_failed`)));
  return ok(resume ? 'resumed' : 'started');
}

// ---------------------------------------------------------------------------------------------
// receiveRallyPost: one discussion post in, at most one start and one reply out.

export type RallyPostOutcome = 'ignored' | 'handled' | 'retry';

function isPortError(error: unknown): error is RallyPortError {
  return error instanceof RallyPortError;
}

function claimed(ledger: DelegationLedger, key: string): boolean {
  return Object.hasOwn(ledger.seen, key);
}

/**
 * Turn one discussion post into at most one start and one reply. `retry` means nothing was claimed
 * and the caller must read the post again; `handled` and `ignored` are final.
 */
export async function receiveRallyPost(
  post: RallyPost,
  context: { readonly workspaceId: string; readonly floor: number },
  deps: RallyDelegationDeps,
): Promise<RallyPostOutcome> {
  const log = (code: string): void => deps.log(`[rally-delegation] ${post.id} ${code}`);
  const now = deps.now();
  // 1. Only a fresh command by a known author on a known artifact, not written by Overdeck, not claimed.
  const command = parseRallyCommand(post.text);
  if (command === null) return 'ignored';
  if (post.createdAt < context.floor || post.createdAt < now - RALLY_POST_MAX_AGE_MS) return 'ignored';
  const { userId, artifactRef } = post;
  if (userId === null || artifactRef === null) return 'ignored';
  if (await deps.store.isOwnPost(post.id)) return 'ignored';
  const key = `rally:${context.workspaceId}:post:${post.id}`;
  if (claimed((await deps.ledger.snapshot()).ledger, key)) return 'ignored';

  // PAN-7796: from here on it is a request, and a person waits for its answer.
  return asOutsideRequest(`Rally post ${post.id}`, async () => {
    // 2-3. Pin the artifact and check that Rally proves the author.
    let resolution: RallyArtifactResolution;
    let proven: boolean;
    try {
      resolution = await deps.port.resolveArtifact(artifactRef);
      if (!resolution.ok) {
        log(`artifact_${resolution.reason}`);
        return 'handled';
      }
      proven = await deps.port.authorIsServerSet();
    } catch (error) {
      log(isPortError(error) && error.code === 'auth' ? 'auth_failed' : 'unavailable');
      return 'retry';
    }
    const artifact = resolution.artifact;
    // PAN-7850: the dashboard that is responsible for the issue answers it.
    if (!isIssueOurs(artifact.formattedId)) {
      log('elsewhere');
      return 'handled';
    }
    const allowed = (await deps.allowedUsers()).includes(userId);

    // 4. Envelope v2, decoded and claimed in the shared ledger.
    const body = {
      workspaceId: context.workspaceId,
      post: { id: post.id },
      user: { id: userId },
      verb: command.verb,
      artifact: { ref: artifact.ref, formattedId: artifact.formattedId, url: artifact.url },
    };
    const result = decodeDelegation(
      { v: 2, eventId: deps.newId(), provider: 'rally', installationId: context.workspaceId, receivedAt: now, actorId: userId, body: JSON.stringify(body) },
      { provider: 'rally', installationId: context.workspaceId, capabilities: proven && allowed ? { start: true } : {} },
    );
    let effects: readonly DelegationEffect[];
    try {
      effects = await deps.ledger.apply(result, now);
    } catch {
      log('ledger_failed');
      return 'retry';
    }
    if (!result.ok) {
      log(result.code);
      return 'handled';
    }
    const effect = effects[0];
    if (effect === undefined) {
      log('duplicate');
      return 'handled';
    }
    const id = artifact.formattedId.toUpperCase();
    const url = deps.issueUrl(id);

    // 5. Claimed, never run: answered once with a link.
    if (effect.kind === 'dashboard') {
      const reason = command.verb !== 'start' ? 'unsupported' : !proven ? 'identity_unproven' : 'not_allowed';
      log(reason);
      await postReply(deps, post.id, artifact.ref, rallyReplyText(reason, id, url));
      return 'handled';
    }

    // 6. Ask the gate, which answers the writer itself, and run.
    const request: RallyRequest = { workspaceId: context.workspaceId, artifact, actorId: userId, postId: post.id };
    let delegation: RallyDelegation;
    try {
      const admission = await deps.gate.admit({
        door: 'rally',
        eventKey: delegationKey(effect.command),
        payload: request,
        // Rally gives the number of the user only.
        writer: { id: userId, name: null },
        owner: await deps.owner(deps.port),
        read: async () => ({
          target: { issueId: id, conversation: null, projectKey: deps.resolveProject(id)?.projectKey ?? null, projects: [] },
          place: { key: `${context.workspaceId}|${artifact.projectId}`, label: id },
          threadKey: `${context.workspaceId}|${artifact.ref}`,
          text: rallyStartText(id),
        }),
      });
      if (!isPassed(admission)) {
        log('waits' in admission ? 'waits' : admission.refused);
        return 'handled';
      }
      delegation = await delegateRally(request, deps);
    } catch (error) {
      log(isPortError(error) && error.code === 'auth' ? 'auth_failed' : 'delegate_failed');
      await deps.ledger.release(delegationKey(effect.command)).catch(() => log('release_failed'));
      return 'retry';
    }
    if (!delegation.ok) {
      log(delegation.reason);
      await postReply(deps, post.id, artifact.ref, rallyRefusalText(delegation, id, url));
      return 'handled';
    }
    log(delegation.outcome);
    await postReply(deps, post.id, delegation.discussion.artifactRef, rallyReplyText(delegation.outcome, id, url, delegation.projectName));
    return 'handled';
  });
}
