/**
 * The Rally delegation service (PAN-6509 WI-8 and WI-9, FR-1, FR-2, FR-3, NFR-1).
 *
 * Progress updates (WI-8). For each active Rally run, `rallyUpdates` compares the issue's derived
 * state with the marks stored on the run and returns the posts the discussion still needs, in
 * order: a new pull request, the start of a "needs a person" episode, ready to merge, and one final
 * result. Few posts by default (D-12): no plan, step or keepalive posts, and no question text
 * (D-11), because a discussion is visible to the whole Rally project. A setting for it is not built yet.
 *
 * `postRallyUpdates` posts each update, then stores its mark. An update that fails to post stops
 * that run's pass and is tried again next time, at most 20 times in this process; then its mark is
 * stored as if posted. If Overdeck stops between Rally accepting a post and the mark being stored,
 * that post can appear twice.
 *
 * The poll loop (WI-9). Commands are read, not received (D-1): a 60-second interval calls `tick`,
 * and a tick that is still running makes the next one return at once. One tick:
 * 1. Reads the opt-in (`integrations.rally`) and the Rally key and workspace. Delegation off, no
 *    key or no workspace ObjectID: the cursor is cleared (D-13) and no Rally call is made.
 * 2. No cursor, or one of another workspace: the cursor starts now, so no earlier post ever runs.
 * 3. Reads posts after `max(floor, at − 5 minutes, now − 24 hours)`, 200 per page and at most 10
 *    pages, and passes each to `receiveRallyPost` in order. The 5-minute overlap catches posts
 *    Rally shows late; the shared ledger keeps them from acting twice.
 * 4. Moves the cursor to the newest post read, or to just before the oldest post that must be read
 *    again (`retry`). A Rally failure while listing posts leaves the cursor and every run unchanged.
 * 5. Posts the updates of every active run of this workspace.
 *
 * The approval gate (PAN-7892). `rallyDoor` runs a start that waited, with the port of the config as it is
 * then. It posts nothing itself: the gate tells the outcome, so one decision is one post.
 *
 * The live port runs each Rally call with a 30-second timeout and turns its failure into
 * `RallyPortError` (`auth` for a refused key). It remembers a definite answer of `authorIsServerSet`
 * for the life of the process and asks again after a failure.
 *
 * Log lines are `[rally-delegation] <id> <code>`: never text, names or keys.
 */
import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import type { DerivedIssueState, DerivedPrState } from '@overdeck/contracts';

import { getDashboardLoopbackApiUrl } from '../../../lib/config.js';
import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import type { NormalizedIntegrationsConfig } from '../../../lib/config-yaml/integrations.js';
import { missingHomeForOutside } from '../../../lib/issue-home.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { trackerCommentRef } from '../../../lib/tracker/foreign-comments.js';
import { rallyObjectId, rallyPlainText } from '../../../lib/tracker/rally-artifact.js';
import { RallyTracker, type RallyConfig } from '../../../lib/tracker/rally.js';
import { resolveTrackerType } from '../../../lib/tracker-utils.js';
import { type ApprovalGate, approvalGate, type GateDoor } from './approval-gate.js';
import { launchIssueCommand, workAgentAction } from './delegation-agents.js';
import {
  delegateRally,
  escapeHtml,
  postReply,
  rallyIssueLink,
  rallyPipelineReady,
  RallyPortError,
  rallyRefusalText,
  RallyRuntime,
  rallyStartText,
  receiveRallyPost,
  type RallyDelegationDeps,
  type RallyPort,
  type RallyRequest,
  type ResolvedRallyProject,
} from './factory-rally.js';
import { rallyOwner } from './gate-owners.js';
import type { IntegrationLedgerStore } from './integration-ledger.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { asOutsideRequest } from './outside-request.js';
import { RallyDelegationStore, type RallyCursor, type RallyRun } from './rally-delegations.js';
import { getRallyConfig } from './tracker-config.js';
import { trackerGaveNoAnswer } from '../../../lib/tracker/missing-answer.js';

export const RALLY_TICK_MS = 60_000;
export const RALLY_OVERLAP_MS = 5 * 60_000;
export const RALLY_CATCH_UP_MS = 24 * 3_600_000;
export const RALLY_PAGE_SIZE = 200;
export const RALLY_MAX_PAGES = 10;
export const RALLY_CALL_TIMEOUT = '30 seconds';

/** An update that fails this many times in one process is given up and its mark stored. */
export const RALLY_UPDATE_MAX_ATTEMPTS = 20;

const UNFINISHED = new Set(['backlog', 'parked', 'planned', 'working', 'in-review', 'changes-requested', 'ready']);

export interface RallyUpdate {
  /** Names the update for the attempt counter and logs. */
  readonly key: string;
  /** The post, or null for a mark-only update. */
  readonly html: string | null;
  /** The run after the update is settled. */
  readonly change: (run: RallyRun) => RallyRun;
  /** Ends the run once the update is settled. */
  readonly finish: boolean;
}

type PrLike = Pick<DerivedPrState, 'url' | 'number'>;

function prLink(pr: PrLike): string {
  const label = pr.url.includes('/-/merge_requests/') ? `Merge request !${pr.number}` : `Pull request #${pr.number}`;
  return `<a href="${escapeHtml(pr.url)}">${label}</a>`;
}

function withKey(run: RallyRun, key: string): RallyRun {
  return run.keys.includes(key) ? run : { ...run, keys: [...run.keys, key] };
}

/** The posts and marks a run still needs for `derived`. Pure. */
export function rallyUpdates(run: RallyRun, derived: DerivedIssueState | null, issueUrl: string): RallyUpdate[] {
  if (derived === null || run.state !== 'active') return [];
  const id = escapeHtml(run.issueId);
  const link = rallyIssueLink(run.issueId, issueUrl);
  const pr = derived.pr ?? null;
  const updates: RallyUpdate[] = [];

  if (pr !== null) {
    const key = `pr:${pr.url}`;
    if (!run.keys.includes(key)) {
      updates.push({ key, html: `${prLink(pr)} is open for ${id}.`, change: (r) => withKey(r, key), finish: false });
    }
  }

  const needsYou = derived.attention === 'needs-you';
  if (needsYou && !run.attentionOpen) {
    updates.push({
      key: 'attention:open',
      html: `${id} needs a person. Answer in Overdeck. ${link}`,
      change: (r) => ({ ...r, attentionOpen: true }),
      finish: false,
    });
  } else if (!needsYou && run.attentionOpen) {
    updates.push({ key: 'attention:closed', html: null, change: (r) => ({ ...r, attentionOpen: false }), finish: false });
  }

  if (derived.state === 'ready') {
    const key = `ready:${pr?.url ?? ''}`;
    if (!run.keys.includes(key)) {
      updates.push({
        key,
        html: `${id} passed review and checks and is ready to merge. ${link}`,
        change: (r) => withKey(r, key),
        finish: false,
      });
    }
  }

  const state = derived.state;
  if (state !== run.lastState) {
    const terminal = state === 'merged' || state === 'closed';
    const sawUnfinished = run.lastState !== null && UNFINISHED.has(run.lastState);
    const setState = (r: RallyRun): RallyRun => ({ ...r, lastState: state });
    if (terminal && sawUnfinished) {
      const merged = state === 'merged' || pr?.merged === true;
      const html = merged
        ? pr !== null
          ? `${id} is done. ${prLink(pr)} is merged.`
          : `${id} is done.`
        : `${id} was closed without a merge. Overdeck will not post more updates here.`;
      updates.push({ key: 'terminal', html, change: setState, finish: true });
    } else {
      // A run first seen merged or closed posts no result and ends quietly; any other change is a mark.
      updates.push({ key: `state:${state}`, html: null, change: setState, finish: terminal });
    }
  }
  return updates;
}

export interface RallyUpdateDeps {
  /** The default port; the service passes the current tick's port to `post` instead. */
  readonly port?: Pick<RallyPort, 'addPost'>;
  readonly store: Pick<RallyDelegationStore, 'updateRun' | 'finishRun' | 'addOwnPost'>;
  now(): number;
  log(line: string): void;
}

/** Posts a run's updates in order and stores each mark; keeps the failure count per update across passes. */
export class RallyUpdatePoster {
  private readonly attempts = new Map<string, number>();

  constructor(private readonly deps: RallyUpdateDeps) {}

  async post(run: RallyRun, updates: readonly RallyUpdate[], port: Pick<RallyPort, 'addPost'> | undefined = this.deps.port): Promise<void> {
    const { deps } = this;
    if (port === undefined) return;
    const note = (key: string, outcome: string): void => deps.log(`[rally-delegation] ${run.issueId} ${key.split(':')[0]} ${outcome}`);
    for (const update of updates) {
      const attemptKey = `${run.runId}|${update.key}`;
      if (update.html !== null) {
        try {
          const postId = await port.addPost(run.artifactRef, update.html);
          this.attempts.delete(attemptKey);
          await deps.store.addOwnPost(postId).catch(() => note(update.key, 'own_post_unrecorded'));
          note(update.key, 'posted');
        } catch {
          const tries = (this.attempts.get(attemptKey) ?? 0) + 1;
          if (tries < RALLY_UPDATE_MAX_ATTEMPTS) {
            this.attempts.set(attemptKey, tries);
            if (tries === 1) note(update.key, 'retry');
            return;
          }
          this.attempts.delete(attemptKey);
          note(update.key, 'gave_up');
        }
      }
      try {
        await deps.store.updateRun(run.issueId, run.runId, deps.now(), update.change);
        if (update.finish) await deps.store.finishRun(run.issueId, run.runId, deps.now());
      } catch {
        note(update.key, 'store_failed');
        return;
      }
      if (update.finish) return;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The live port: RallyDiscussions Effects as promises that reject with RallyPortError.

function tagOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && typeof (error as { _tag?: unknown })._tag === 'string' ? (error as { _tag: string })._tag : undefined;
}

type PortResult<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly code: 'auth' | 'unavailable' };

/** Runs one Rally call under the deadline; the failure is classified inside the pipeline, where its tag is reliable. */
async function call<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  const result = await Effect.runPromise(
    Effect.suspend(() => effect).pipe(
      Effect.timeout(RALLY_CALL_TIMEOUT),
      Effect.map((value): PortResult<A> => ({ ok: true, value })),
      Effect.catch((error) => Effect.succeed<PortResult<A>>({ ok: false, code: tagOf(error) === 'TrackerAuthError' ? 'auth' : 'unavailable' })),
    ),
  ).catch((): PortResult<A> => ({ ok: false, code: 'unavailable' }));
  if (!result.ok) throw new RallyPortError(result.code);
  return result.value;
}

/** The author check's definite answer, per Rally server; forgotten after a failure. */
const authorAnswers = new Map<string, boolean>();

export function liveRallyPort(config: RallyConfig): RallyPort {
  const discussions = new RallyTracker(config).discussions();
  const server = config.server ?? 'https://rally1.rallydev.com';
  return {
    listPosts: (sinceMs) => call(discussions.listPosts(sinceMs)),
    resolveArtifact: (ref) => call(discussions.resolveArtifact(ref)),
    projectWithin: (projectId, rootId) => call(discussions.projectWithin(projectId, rootId)),
    async authorIsServerSet() {
      const known = authorAnswers.get(server);
      if (known !== undefined) return known;
      const answer = await call(discussions.authorIsServerSet());
      authorAnswers.set(server, answer);
      return answer;
    },
    currentUser: () => call(discussions.currentUser()),
    addPost: (artifactRef, html) => call(discussions.addPost(artifactRef, html)),
  };
}

// ---------------------------------------------------------------------------------------------
// The service.

export interface RallyDelegationService {
  tick(): Promise<void>;
  stop(): void;
}

type HandlerDeps = Omit<RallyDelegationDeps, 'gate' | 'port' | 'store' | 'ledger' | 'allowedUsers' | 'now' | 'log'>;

export interface RallyServiceDeps {
  readonly ledger: Pick<IntegrationLedgerStore, 'apply' | 'release' | 'snapshot'>;
  readonly gate?: Pick<ApprovalGate, 'admit' | 'register'>;
  readonly store?: RallyDelegationStore;
  /** `integrations.rally` of the global config. */
  readonly settings?: () => Promise<NormalizedIntegrationsConfig['rally']>;
  readonly rallyConfig?: () => RallyConfig | null;
  readonly port?: (config: RallyConfig) => RallyPort;
  readonly derivedState?: (issueId: string) => DerivedIssueState | null;
  readonly handler?: Partial<HandlerDeps>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly intervalMs?: number;
}

function liveResolveProject(issueId: string): ResolvedRallyProject | null {
  const resolved = resolveProjectFromIssueSync(issueId);
  if (resolved === null) return null;
  const rallyProject = getProjectSync(resolved.projectKey)?.rally_project ?? null;
  return { projectKey: resolved.projectKey, projectName: resolved.projectName, projectPath: resolved.projectPath, rallyProject };
}

/** `<base>/issues/<id>`: the public dashboard URL inside the server, else the loopback API. */
function liveIssueUrlBase(): string {
  return (process.env.DASHBOARD_URL || getDashboardLoopbackApiUrl()).replace(/\/+$/, '');
}

const RALLY_OFF = 'Rally delegation is off, or its API key or workspace is missing. Check the Rally settings, then try again.';

/** Rally at the approval gate. `handler` gives the dependencies of now, or null while Rally is off. */
export function rallyDoor(handler: () => Promise<RallyDelegationDeps | null>): GateDoor<RallyRequest> {
  const issueOf = ({ artifact }: RallyRequest): string => artifact.formattedId.toUpperCase();
  return {
    name: 'rally',
    account: ({ workspaceId }) => workspaceId,
    async tell({ postId, artifact }, text) {
      const deps = await handler();
      if (deps === null || !(await postReply(deps, postId, artifact.ref, escapeHtml(text)))) throw new Error('the reply was not posted');
    },
    comments: (request) => [trackerCommentRef('rally', issueOf(request), request.postId)],
    async allowed({ actorId }) {
      const deps = await handler();
      // An off switch says nothing about the list: `run` tells the owner.
      return deps === null || (await deps.allowedUsers()).includes(actorId);
    },
    // A post cannot be read alone, and the owner's approval counts for the start, not for its words.
    current: async () => 'unknown',
    async run(request, as) {
      const id = issueOf(request);
      if (as.text !== rallyStartText(id)) return { ok: false, reason: 'A Rally start carries no text to the agent. Approve it unchanged, or decline it.' };
      const deps = await handler();
      if (deps === null) return { ok: false, reason: RALLY_OFF };
      const delegation = await asOutsideRequest(`Rally post ${request.postId}`, () => delegateRally(request, deps));
      deps.log(`[rally-delegation] ${request.postId} ${delegation.ok ? delegation.outcome : delegation.reason}`);
      return delegation.ok ? { ok: true } : { ok: true, nothingStarted: rallyPlainText(rallyRefusalText(delegation, id, deps.issueUrl(id))) };
    },
  };
}

export function startRallyDelegation(deps: RallyServiceDeps): RallyDelegationService {
  const gate = deps.gate ?? approvalGate;
  const store = deps.store ?? new RallyDelegationStore();
  const settings = deps.settings ?? (async () => (await loadConfigNoMigration()).config.integrations.rally);
  const rallyConfig = deps.rallyConfig ?? getRallyConfig;
  const makePort = deps.port ?? liveRallyPort;
  const derivedState = deps.derivedState ?? ((issueId: string) => getSharedIssueService().getDerivedState(issueId));
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));
  let base: string | null = null;
  const handler: HandlerDeps = {
    owner: rallyOwner,
    runtime: new RallyRuntime(),
    resolveProject: liveResolveProject,
    missingHome: (issueId) => missingHomeForOutside(issueId)?.message ?? null,
    trackerOf: resolveTrackerType,
    pipelineReady: rallyPipelineReady,
    workAgentAction,
    launch: launchIssueCommand,
    issueUrl: (issueId) => `${(base ??= liveIssueUrlBase())}/issues/${encodeURIComponent(issueId)}`,
    newId: randomUUID,
    ...deps.handler,
  };
  const poster = new RallyUpdatePoster({ store, now, log });
  let running = false;
  let stopped = false;

  async function setCursorIfChanged(current: RallyCursor | null, next: RallyCursor | null): Promise<void> {
    if (current === null && next === null) return;
    if (current !== null && next !== null && current.workspaceId === next.workspaceId && current.floor === next.floor && current.at === next.at) return;
    await store.setCursor(next);
  }

  async function readPosts(port: RallyPort, handlerDeps: RallyDelegationDeps, workspaceId: string, cursor: RallyCursor): Promise<boolean> {
    const at = now();
    let since = Math.max(cursor.floor, cursor.at - RALLY_OVERLAP_MS, at - RALLY_CATCH_UP_MS);
    let newest: number | null = null;
    let oldestRetry: number | null = null;
    for (let page = 0; page < RALLY_MAX_PAGES; page += 1) {
      let posts: Awaited<ReturnType<RallyPort['listPosts']>>;
      try {
        posts = await port.listPosts(since);
      } catch (error) {
        // PAN-7396: not asked (low-data mode, or Rally is unreachable). The cursor stays, so the next answer covers the gap.
        if (trackerGaveNoAnswer(error)) return false;
        log(`[rally-delegation] - ${error instanceof RallyPortError && error.code === 'auth' ? 'auth_failed' : 'unavailable'}`);
        return false;
      }
      for (const post of posts) {
        const outcome = await receiveRallyPost(post, { workspaceId, floor: cursor.floor }, handlerDeps);
        if (outcome === 'retry' && (oldestRetry === null || post.createdAt < oldestRetry)) oldestRetry = post.createdAt;
        if (newest === null || post.createdAt > newest) newest = post.createdAt;
      }
      const last = posts.at(-1)?.createdAt;
      if (posts.length < RALLY_PAGE_SIZE || last === undefined || last <= since) break;
      since = last;
    }
    const nextAt = oldestRetry !== null ? oldestRetry - 1 : (newest ?? cursor.at);
    await setCursorIfChanged(cursor, { ...cursor, at: nextAt });
    return true;
  }

  async function postUpdates(port: RallyPort, workspaceId: string): Promise<void> {
    for (const run of await store.activeRuns()) {
      if (stopped) return;
      if (run.workspaceId !== workspaceId) continue;
      let derived: DerivedIssueState | null;
      try {
        derived = derivedState(run.issueId);
      } catch {
        derived = null;
      }
      await poster.post(run, rallyUpdates(run, derived, handler.issueUrl(run.issueId)), port);
    }
  }

  /** The handler over the settings of now; null while delegation is off or Rally is not set up. */
  async function connected(): Promise<{ readonly workspaceId: string; readonly deps: RallyDelegationDeps } | null> {
    const opt = await settings();
    const config = rallyConfig();
    const workspaceId = rallyObjectId(config?.workspace);
    if (!opt.delegation || config === null || !config.apiKey || workspaceId === null) return null;
    const allowedUsers = async () => (await settings()).allowedUsers;
    return { workspaceId, deps: { ...handler, gate, port: makePort(config), store, ledger: deps.ledger, allowedUsers, now, log } };
  }

  async function tickOnce(): Promise<void> {
    const connection = await connected();
    const cursor = await store.cursor();
    if (connection === null) {
      await setCursorIfChanged(cursor, null);
      return;
    }
    const { workspaceId, deps: handlerDeps } = connection;
    const { port } = handlerDeps;
    if (cursor === null || cursor.workspaceId !== workspaceId) {
      const at = now();
      await store.setCursor({ workspaceId, floor: at, at });
    } else {
      if (!(await readPosts(port, handlerDeps, workspaceId, cursor))) return;
    }
    await postUpdates(port, workspaceId);
  }

  async function tick(): Promise<void> {
    if (running || stopped) return;
    running = true;
    try {
      await tickOnce();
    } catch {
      log('[rally-delegation] - tick_failed');
    } finally {
      running = false;
    }
  }

  const stopDoor = gate.register(rallyDoor(async () => (await connected())?.deps ?? null));
  const timer = setInterval(() => void tick(), deps.intervalMs ?? RALLY_TICK_MS);
  return {
    tick,
    stop() {
      stopped = true;
      stopDoor();
      clearInterval(timer);
    },
  };
}
