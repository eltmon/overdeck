/**
 * `GET` and `POST /api/issue-homes` (PAN-7807): the home project of tickets whose issue prefix
 * several registered projects share. See `src/lib/issue-home.ts` for what a home is.
 *
 * GET (`read:state`) answers `{ shared, homes, tickets }`: the projects by shared prefix, every known
 * home of their tickets, and for each ticket of `?issues=A-1,A-2` its status and a suggestion.
 * Without `issues`, `tickets` is empty and no repository is read, so a page may ask often.
 *
 * POST (`operate`) takes `{ homes: { "ACME-3": "monolith" } }` and answers one result per ticket: 200
 * when at least one home was saved, else 409. The operator, the Flywheel, and a conversation of a
 * project that shares the prefix may choose; every isolated agent token gets 403, on GET as well.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import { isIsolatedAgentCredential } from '../../../lib/agent-isolation/config.js';
import { issueHomeStatus, IssueHomeRefusedError, setIssueHome, sharedPrefixHomes, suggestIssueHome } from '../../../lib/issue-home.js';
import { extractPrefix, parseIssueId } from '../../../lib/issue-id.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { projectsForPrefix } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { getSharedIssueService, isSharedIssueServiceStarted } from '../services/issue-service-singleton.js';
import { rowAtSharedHome } from '../services/shared-tracker-poll.js';
import { rejectUnsafeDashboardMutationRequest, resolveRequestCredential, type DashboardCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { membersMutationCaller } from './issue-members.js';

const MAX_TICKETS = 200;
/** Each ticket reads the branches of every sharer, so only this many are looked at together. */
const TOGETHER = 8;

export type TicketHome =
  | { status: 'home'; home: string }
  | { status: 'missing'; sharers: Array<{ key: string; name: string }>; message: string; suggestion: { key: string; reason: string } | null }
  | { status: 'unclaimed' };

export type SaveHomeResult = { saved: true; home: string } | { saved: false; error: string };

export interface IssueHomesRouteDeps {
  credential(request: HttpServerRequest.HttpServerRequest): DashboardCredential | null;
  rejectMutation(request: HttpServerRequest.HttpServerRequest): HttpServerResponse.HttpServerResponse | null;
  conversationProject(name: string): string | null;
  /** The labels of a ticket as its tracker's last read has them. */
  labelsOf(issueId: string): string[];
  /** Shows the tickets under their new home. */
  refresh(issueIds: readonly string[]): void;
}

/** Moves the tickets' rows to their new home without a tracker request, and derives their state there. */
export function refreshRows(issueIds: readonly string[]): void {
  if (!isSharedIssueServiceStarted()) return;
  const issues = getSharedIssueService();
  const wanted = new Set(issueIds);
  for (const row of issues.getCachedTrackerIssues()) {
    if ((row.source === 'jira' || row.source === 'rally') && wanted.has(String(row.identifier).toUpperCase())) {
      issues.patchIssue(row.identifier, { project: rowAtSharedHome(row.source, row).project });
    }
  }
  issues.scheduleDerivedStateRefreshForIssues(issueIds.map((identifier) => ({ identifier })));
}

const defaultDeps: IssueHomesRouteDeps = {
  credential: resolveRequestCredential,
  rejectMutation: (request) => rejectUnsafeDashboardMutationRequest(request),
  conversationProject: (name) => getConversationByName(name)?.projectKey ?? null,
  labelsOf: (issueId) => (isSharedIssueServiceStarted() ? [...getSharedIssueService().getTrackerIssue(issueId)?.labels ?? []] : []),
  refresh: refreshRows,
};

async function forEachTicket<T>(ids: readonly string[], run: (id: string) => Promise<T>): Promise<Record<string, T>> {
  const answers: Array<[string, T]> = [];
  for (let start = 0; start < ids.length; start += TOGETHER) {
    answers.push(...await Promise.all(ids.slice(start, start + TOGETHER).map(async (id): Promise<[string, T]> => [id, await run(id)])));
  }
  return Object.fromEntries(answers);
}

async function ticketHome(id: string, deps: IssueHomesRouteDeps): Promise<TicketHome> {
  const status = issueHomeStatus(id);
  if (status.kind === 'home') return { status: 'home', home: status.project.projectKey };
  if (status.kind === 'unclaimed') return { status: 'unclaimed' };
  return { status: 'missing', sharers: status.sharers, message: status.message, suggestion: await suggestIssueHome(id, deps.labelsOf(id)) };
}

async function getIssueHomes(credential: DashboardCredential | null, asked: string | null, deps: IssueHomesRouteDeps): Promise<HttpServerResponse.HttpServerResponse> {
  if (credential && isIsolatedAgentCredential(credential)) return jsonResponse({ error: 'an agent token cannot read the homes of tickets' }, { status: 403 });
  const ids = [...new Set((asked ?? '').split(',').map((id) => id.trim().toUpperCase()).filter(Boolean))];
  if (ids.length > MAX_TICKETS) return jsonResponse({ error: `issues takes at most ${MAX_TICKETS} tickets` }, { status: 400 });
  return jsonResponse({ ...await sharedPrefixHomes(), tickets: await forEachTicket(ids, (id) => ticketHome(id, deps)) });
}

/** Ticket (upper-case) → chosen project, or what is wrong with the body. */
function chosenHomes(value: unknown): Map<string, string> | string {
  const usage = 'Body must be JSON with homes: an object of ticket to project key, for example {"homes": {"ACME-3": "monolith"}}';
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return usage;
  const chosen = new Map<string, string>();
  for (const [ticket, key] of Object.entries(value)) {
    const id = ticket.toUpperCase();
    if (typeof key !== 'string' || key === '') return usage;
    if (parseIssueId(id) === null) return `${JSON.stringify(ticket)} is not a ticket ID`;
    if (chosen.has(id)) return `${id} is named twice`;
    chosen.set(id, key);
  }
  if (chosen.size === 0) return usage;
  return chosen.size > MAX_TICKETS ? `homes takes at most ${MAX_TICKETS} tickets` : chosen;
}

async function postIssueHomes(credential: DashboardCredential | null, homes: unknown, deps: IssueHomesRouteDeps): Promise<HttpServerResponse.HttpServerResponse> {
  const caller = membersMutationCaller(credential, deps);
  if (caller.kind === 'refused') {
    return jsonResponse({
      error: caller.status === 401 ? caller.reason : 'this caller cannot choose the home of a ticket; ask the operator or a conversation of a project that shares the prefix',
    }, { status: caller.status });
  }
  const chosen = chosenHomes(homes);
  if (typeof chosen === 'string') return jsonResponse({ error: chosen }, { status: 400 });
  if (caller.kind === 'conversation') {
    const foreign = [...chosen.keys()].find((id) => !projectsForPrefix(extractPrefix(id)!).some(({ key }) => key === caller.projectKey));
    if (foreign) return jsonResponse({ error: `the project of this conversation does not share the prefix of ${foreign}` }, { status: 403 });
  }

  const results = await forEachTicket([...chosen.keys()], async (id): Promise<SaveHomeResult> => {
    const home = chosen.get(id)!;
    try {
      await setIssueHome(id, home);
      return { saved: true, home };
    } catch (error) {
      // One ticket that fails must not hide which others were saved.
      if (!(error instanceof IssueHomeRefusedError)) console.warn(`[issue-homes] ${id}: could not save the home:`, error);
      return { saved: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  const saved = Object.keys(results).filter((id) => results[id]!.saved);
  if (saved.length > 0) deps.refresh(saved);
  return jsonResponse({ results }, { status: saved.length > 0 ? 200 : 409 });
}

/** The route layer over `deps`; production uses {@link issueHomesRouteLayer}. */
export function createIssueHomesRouteLayer(deps: IssueHomesRouteDeps = defaultDeps) {
  const getRoute = HttpRouter.add('GET', '/api/issue-homes', httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const asked = new URL(request.url, 'http://localhost').searchParams.get('issues');
    return yield* Effect.promise(() => getIssueHomes(deps.credential(request), asked, deps));
  })));

  const postRoute = HttpRouter.add('POST', '/api/issue-homes', httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rejected = deps.rejectMutation(request);
    if (rejected) return rejected;
    const text = yield* request.text;
    let body: { homes?: unknown } | null = null;
    try { body = JSON.parse(text) as { homes?: unknown } | null; } catch { /* answered as a wrong body */ }
    return yield* Effect.promise(() => postIssueHomes(deps.credential(request), body?.homes ?? null, deps));
  })));

  return Layer.mergeAll(getRoute, postRoute);
}

export const issueHomesRouteLayer = createIssueHomesRouteLayer();
