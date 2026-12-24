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
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import type { ChannelPermissionRequestSnapshot } from '@overdeck/contracts';

import { channelOfRequest } from '../channel-peer.js';
import { listProjectsSync } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { type IssueStateGaps, issueStateGaps, NO_ISSUE_STATE_GAPS } from '../services/issue-states-known.js';
import { ReadModelService } from '../read-model.js';
import { buildNeedsYou, type NeedsYouAgent, type NeedsYouFeed } from '../services/needs-you-feed.js';
import { type NeedsYouFeedName, type NeedsYouFeeds, readNeedsYouFeeds } from '../services/needs-you-state.js';
import { redactPermissionInputPreview } from './agent-permissions.js';
import { rejectUnauthorizedDashboardRequest, resolveRequestCredential } from './dashboard-auth.js';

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
): Promise<{ conversations: unknown[]; agents: LocalNeedsYouAgent[]; issues: LocalNeedsYouIssue[]; issuesPending?: string[]; issuesFailed?: string[] }> {
  // Read before the snapshot: a project that is known here has its states in the snapshot.
  const gaps = deps.issueStateGaps?.() ?? NO_ISSUE_STATE_GAPS;
  const [feed, snapshot] = await Promise.all([deps.build(), deps.snapshot()]);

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
    ...(gaps.failed.length > 0 ? { issuesFailed: gaps.failed.map(({ key }) => key) } : {}) };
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
    return yield* Effect.promise(() =>
      handleLocalNeedsYou({ build: () => buildNeedsYou(), snapshot: () => Effect.runPromise(readModel.getSnapshot), issueStateGaps: () => issueStateGaps(listProjectsSync()) }),
    );
  }),
);

/** Their own routes answer only the operator's session or the internal token. */
const ROOT_FEEDS: ReadonlySet<NeedsYouFeedName> = new Set(['mcpSignIns', 'connectorRequests', 'connectorNotices', 'budgetHolds']);

/** PAN-7177: only the feeds this caller may read on their own routes. */
export function needsYouFeedsFor(answer: NeedsYouFeeds, caller: { kind: string | undefined; viaChannel: boolean }): NeedsYouFeeds {
  const root = caller.kind === 'root-session' || caller.kind === 'internal-token';
  const mayReadFleet = !caller.viaChannel || caller.kind === 'phone';
  const mayRead = (name: NeedsYouFeedName): boolean => {
    if (name === 'fleet') return mayReadFleet;
    // PAN-7201: this answer holds every question, and an agent's token may read only its own (`GET /api/questions`).
    if (name === 'questions') return caller.kind !== undefined && caller.kind !== 'token';
    return root || !ROOT_FEEDS.has(name);
  };
  return {
    revision: answer.revision,
    feeds: Object.fromEntries(Object.entries(answer.feeds).filter(([name]) => mayRead(name as NeedsYouFeedName))),
    ages: Object.fromEntries(Object.entries(answer.ages).filter(([name]) => mayRead(name as NeedsYouFeedName))),
    unanswered: answer.unanswered.filter(mayRead),
    ...(answer.issueStateGaps ? { issueStateGaps: answer.issueStateGaps } : {}),
  };
}

/** PAN-7177: the feeds behind "Needs you" in one read. `revision` is the one a `needs_you.changed` event named. */
const needsYouFeedsRoute = HttpRouter.add(
  'GET',
  '/api/needs-you/feeds',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnauthorizedDashboardRequest(request);
    if (authError) return authError;
    const wanted = Number.parseInt(new URL(request.url, 'http://localhost').searchParams.get('revision') ?? '', 10);
    const answer = yield* Effect.promise(() => readNeedsYouFeeds(Number.isNaN(wanted) ? undefined : wanted));
    const caller = { kind: resolveRequestCredential(request)?.kind, viaChannel: channelOfRequest(request) !== null };
    return HttpServerResponse.setHeader(jsonResponse(needsYouFeedsFor(answer, caller)), 'Cache-Control', 'no-store');
  }),
);

export const needsYouRouteLayer = Layer.mergeAll(needsYouRoute, needsYouFeedsRoute);
