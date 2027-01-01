/**
 * `GET /api/needs-you` (PAN-4944, PAN-4927 W-APPR1, D-1–D-3): this machine's
 * Needs-You feed for any token with `read:conversations` — unlike `GET
 * /api/machines/needs-you`, which answers only a machine credential. Agent
 * rows are enriched with the ids `list_pending_input`'s answer tools need:
 * `pendingAskUserQuestion` (from the read-model snapshot) and
 * `permissionRequests` (from the read model's open channel permission
 * requests, preview redacted). `buildNeedsYou()` itself is untouched (NFR-6);
 * enrichment happens only here.
 *
 * PAN-5762: `issues` lists the issues whose derived state says
 * `attention: 'needs-you'` and that have nothing to answer here, such as a
 * stack that would not start (a deferred verification at its cap,
 * `verificationDeferralNeedsYou`). It comes from the read model's derived
 * issue states, the source the dashboard's own Needs you list reads. An issue
 * whose agent already has a row in `agents` is left out: a blocked question or
 * permission prompt, or an open `pan ask` (enriched as the agent's
 * askUserQuestion), is answered there.
 *
 * PAN-7255: `issuesPending` names the projects whose issue states are not worked
 * out yet since the start, and `issuesFailed` those where every try failed. For
 * them a missing issue does not mean "none".
 * PAN-7680: `projectsOld` names those that were not checked lately, and `projectsUnreadable` those of them
 * that could not be: what is listed for them can be out of date.
 *
 * PAN-7283: `items` is the one list that every page shows, for what this caller may read, as text
 * and ids only (`listEntry`). `itemsMissing` names sources that have not answered yet. `?items=0`
 * leaves both out, for a caller that needs only who waits and cannot wait for every source.
 * PAN-8361: `items` has every open agent question for every caller. A caller that may not read the
 * questions gets the title and who asked, never the background, the choices, the link or the answer.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import type { ChannelPermissionRequestSnapshot, NeedsYouListItem } from '@overdeck/contracts';

import { channelOfRequest } from '../channel-peer.js';
import { listProjectsSync } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { type IssueStateGaps, issueStateGaps, NO_ISSUE_STATE_GAPS } from '../services/issue-states-known.js';
import { ReadModelService } from '../read-model.js';
import { buildNeedsYou, type NeedsYouAgent, type NeedsYouFeed } from '../services/needs-you-feed.js';
import { mayReadFeed, type NeedsYouCaller, needsYouReader } from '../services/needs-you-access.js';
import { type NeedsYouListAnswer, readNeedsYouList } from '../services/needs-you-list.js';
import { type NeedsYouFeedName, type NeedsYouFeeds, readNeedsYouFeeds } from '../services/needs-you-state.js';
import { redactPermissionInputPreview } from './agent-permissions.js';
import { credentialScopes, rejectUnauthorizedDashboardRequest, resolveRequestCredential } from './dashboard-auth.js';

export interface LocalNeedsYouSnapshot {
  agents: ReadonlyArray<{ id: string; issueId?: string | null; pendingAskUserQuestion?: unknown }>;
  channelPermissionRequests?: ReadonlyArray<ChannelPermissionRequestSnapshot>;
  derivedIssueStates?: ReadonlyArray<{ issueId: string; state?: string; attention?: string }>;
}

/** PAN-5762: an issue that needs the operator, with nothing on an agent to answer. */
export interface LocalNeedsYouIssue {
  issueId: string;
  state: string | null;
}

export interface LocalNeedsYouDeps {
  build: () => Promise<NeedsYouFeed>;
  snapshot: () => Promise<LocalNeedsYouSnapshot>;
  /** PAN-7255: projects whose issue states are not known since the start. */
  issueStateGaps?: () => IssueStateGaps;
  /** PAN-7283: the one list, for this caller. */
  list?: () => Promise<NeedsYouListAnswer>;
  /** PAN-8361: this caller may read the background of a question. Without it, an entry has only its title and asker. */
  mayReadQuestions?: boolean;
}

/** One item of the list as text and ids. What a tool call would run is shown only on its own route, redacted. */
export interface NeedsYouEntry extends Pick<NeedsYouListItem, 'key' | 'kind' | 'title' | 'ask' | 'issueId' | 'projectKey' | 'since' | 'target'> {
  /** The agents and conversations that wait at this item. */
  waiting?: string[];
  /** PAN-8361: who asked an agent question, and whether that agent or conversation has ended. */
  askedBy?: string;
  askerEnded?: boolean;
}

export function listEntry({ key, kind, title, ask, issueId, projectKey, since, target, subjects, decision }: NeedsYouListItem, mayReadQuestions: boolean): NeedsYouEntry {
  const question = decision?.agentQuestion;
  return {
    key, kind, title, issueId, projectKey, since, target,
    ask: question && !mayReadQuestions ? `Asked by ${question.askerLabel}${question.askerEnded ? ', which has ended' : ''}. The dashboard has the choices.` : ask,
    ...(subjects ? { waiting: subjects.map((subject) => subject.agentId) } : {}),
    ...(question ? { askedBy: question.askerLabel, askerEnded: question.askerEnded } : {}),
  };
}

/** A list that cannot be built must not hide who waits: the answer then has none. */
function noList(error: unknown): undefined {
  console.error('[needs-you] the list could not be built:', error instanceof Error ? error.message : String(error));
  return undefined;
}

export interface LocalNeedsYouPermissionRequest {
  requestId: string;
  toolName: string;
  description: string;
  inputPreview: string;
  createdAt: string;
}

export interface LocalNeedsYouAgent extends NeedsYouAgent {
  pendingAskUserQuestion?: unknown;
  permissionRequests?: LocalNeedsYouPermissionRequest[];
}

export async function localNeedsYou(
  deps: LocalNeedsYouDeps,
): Promise<{ conversations: unknown[]; agents: LocalNeedsYouAgent[]; issues: LocalNeedsYouIssue[]; issuesPending?: string[]; issuesFailed?: string[]; projectsOld?: string[]; projectsUnreadable?: string[]; items?: NeedsYouEntry[]; itemsMissing?: string[] }> {
  // Read before the snapshot: a project that is known here has its states in the snapshot.
  const gaps = deps.issueStateGaps?.() ?? NO_ISSUE_STATE_GAPS;
  const [feed, snapshot, list] = await Promise.all([deps.build(), deps.snapshot(), deps.list?.().catch(noList)]);

  const requestsByAgent = new Map<string, LocalNeedsYouPermissionRequest[]>();
  const issueIdByAgent = new Map<string, string>();
  for (const request of snapshot.channelPermissionRequests ?? []) {
    const entry: LocalNeedsYouPermissionRequest = {
      requestId: request.requestId,
      toolName: request.toolName,
      description: request.description,
      inputPreview: redactPermissionInputPreview(request.inputPreview),
      createdAt: request.createdAt,
    };
    const existing = requestsByAgent.get(request.agentId);
    if (existing) existing.push(entry);
    else requestsByAgent.set(request.agentId, [entry]);
    if (request.issueId && !issueIdByAgent.has(request.agentId)) issueIdByAgent.set(request.agentId, request.issueId);
  }
  for (const list of requestsByAgent.values()) list.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));

  const snapshotAgentsById = new Map(snapshot.agents.map((agent) => [agent.id, agent]));
  const seenIds = new Set<string>();
  const agents: LocalNeedsYouAgent[] = [];

  for (const agentRow of feed.agents) {
    seenIds.add(agentRow.id);
    const agent: LocalNeedsYouAgent = { ...agentRow };
    const snapshotAgent = snapshotAgentsById.get(agentRow.id);
    if (snapshotAgent?.pendingAskUserQuestion) agent.pendingAskUserQuestion = snapshotAgent.pendingAskUserQuestion;
    const permissionRequests = requestsByAgent.get(agentRow.id);
    if (permissionRequests) {
      agent.permissionRequests = permissionRequests;
      if (!agent.pendingInputKinds.includes('permissionRequest')) agent.pendingInputKinds = [...agent.pendingInputKinds, 'permissionRequest'];
    }
    agents.push(agent);
  }

  for (const [agentId, permissionRequests] of requestsByAgent) {
    if (seenIds.has(agentId)) continue;
    const snapshotAgent = snapshotAgentsById.get(agentId);
    agents.push({
      id: agentId,
      issueId: issueIdByAgent.get(agentId) ?? snapshotAgent?.issueId ?? null,
      pendingInputKinds: ['permissionRequest'],
      permissionRequests,
    });
  }

  agents.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const answerableIssueIds = new Set(agents.flatMap((agent) => (agent.issueId ? [agent.issueId.toUpperCase()] : [])));
  const issues: LocalNeedsYouIssue[] = (snapshot.derivedIssueStates ?? [])
    .filter((derived) => derived.attention === 'needs-you' && !answerableIssueIds.has(derived.issueId.toUpperCase()))
    .map((derived) => ({ issueId: derived.issueId, state: derived.state ?? null }))
    .sort((a, b) => (a.issueId < b.issueId ? -1 : a.issueId > b.issueId ? 1 : 0));

  return { conversations: feed.conversations, agents, issues,
    ...(gaps.waiting.length > 0 ? { issuesPending: gaps.waiting.map(({ key }) => key) } : {}),
    ...(gaps.failed.length > 0 ? { issuesFailed: gaps.failed.map(({ key }) => key) } : {}),
    ...(gaps.old.length > 0 ? { projectsOld: gaps.old.map(({ key }) => key) } : {}),
    ...(gaps.unreadable.length > 0 ? { projectsUnreadable: gaps.unreadable.map(({ key }) => key) } : {}),
    ...(list ? { items: list.items.map((item) => listEntry(item, deps.mayReadQuestions === true)), ...(list.missing.length > 0 ? { itemsMissing: list.missing } : {}) } : {}) };
}

export async function handleLocalNeedsYou(deps: LocalNeedsYouDeps): Promise<ReturnType<typeof jsonResponse>> {
  try {
    return jsonResponse(await localNeedsYou(deps));
  } catch (error) {
    console.error('[needs-you] local feed failed:', error instanceof Error ? error.message : String(error));
    return jsonResponse({ error: 'the Needs-You feed could not be built' }, { status: 500 });
  }
}

const needsYouRoute = HttpRouter.add(
  'GET',
  '/api/needs-you',
  Effect.gen(function* () {
    const readModel = yield* ReadModelService;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const wantsItems = new URL(request.url, 'http://localhost').searchParams.get('items') !== '0';
    const caller = needsYouCaller(request);
    return yield* Effect.promise(() =>
      handleLocalNeedsYou({ build: () => buildNeedsYou(), snapshot: () => Effect.runPromise(readModel.getSnapshot), issueStateGaps: () => issueStateGaps(listProjectsSync()),
        ...(wantsItems ? { list: () => readNeedsYouList(needsYouReader(caller, { questionTitles: true })), mayReadQuestions: mayReadFeed('questions', caller) } : {}) }),
    );
  }),
);

function needsYouCaller(request: HttpServerRequest.HttpServerRequest): NeedsYouCaller {
  const credential = resolveRequestCredential(request);
  return { kind: credential?.kind, viaChannel: channelOfRequest(request) !== null, scopes: credential ? credentialScopes(credential) : [] };
}

/** PAN-7177: only the feeds this caller may read on their own routes. */
export function needsYouFeedsFor(answer: NeedsYouFeeds, caller: Pick<NeedsYouCaller, 'kind' | 'viaChannel'>): NeedsYouFeeds {
  const mayRead = (name: NeedsYouFeedName): boolean => mayReadFeed(name, caller);
  return {
    revision: answer.revision,
    feeds: Object.fromEntries(Object.entries(answer.feeds).filter(([name]) => mayRead(name as NeedsYouFeedName))),
    ages: Object.fromEntries(Object.entries(answer.ages).filter(([name]) => mayRead(name as NeedsYouFeedName))),
    unanswered: answer.unanswered.filter(mayRead),
    ...(answer.issueStateGaps ? { issueStateGaps: answer.issueStateGaps } : {}),
  };
}

/**
 * PAN-7177: the feeds behind "Needs you" in one read. `revision` is the one a `needs_you.changed` event named.
 * PAN-7283: with `list=1`, also `list`, the one list built from them for this caller. It is left out while a
 * source has not answered yet, and an older server never sends it: the page then builds it itself. Only a
 * page that a person can see asks for it.
 */
const needsYouFeedsRoute = HttpRouter.add(
  'GET',
  '/api/needs-you/feeds',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnauthorizedDashboardRequest(request);
    if (authError) return authError;
    const params = new URL(request.url, 'http://localhost').searchParams;
    const asked = Number.parseInt(params.get('revision') ?? '', 10);
    const wanted = Number.isNaN(asked) ? undefined : asked;
    const caller = needsYouCaller(request);
    const body = yield* Effect.promise(async () => {
      if (params.get('list') !== '1') return needsYouFeedsFor(await readNeedsYouFeeds(wanted), caller);
      const answer = await readNeedsYouList(needsYouReader(caller), wanted).catch(noList);
      if (!answer) return needsYouFeedsFor(await readNeedsYouFeeds(wanted), caller);
      return { ...needsYouFeedsFor(answer.feeds, caller), ...(answer.missing.length === 0 ? { list: answer.items } : {}) };
    });
    return HttpServerResponse.setHeader(jsonResponse(body), 'Cache-Control', 'no-store');
  }),
);

export const needsYouRouteLayer = Layer.mergeAll(needsYouRoute, needsYouFeedsRoute);
