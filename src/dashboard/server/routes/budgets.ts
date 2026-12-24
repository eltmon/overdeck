/**
 * Budget hold routes (PAN-6517 D-13, D-14).
 *
 * - `GET /api/budgets/holds` lists the open holds, newest first. A project
 *   hold of an ended period is left out: a new period has a new scope key, so
 *   it never blocks a launch again (it stays unresolved in the ledger).
 * - `POST /api/budgets/holds/:id/resume` raises the matching limit with a
 *   logged grant and resolves every open hold of that scope. It appends the
 *   audit line first; when that append fails, it answers 500 and changes
 *   nothing. It never starts an agent: the operator starts the issue again.
 *
 * Both admit only a root credential (the internal token or the root session);
 * an agent token, a paired device or a linked machine gets 403. Their
 * route-scope rows are `admin`, which no agent token holds.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { appendBudgetAudit, type BudgetAuditAdd } from '../../../lib/cloister/budget-audit.js';
import { type Grant, type HoldReason, parseProjectBudget, periodStart } from '../../../lib/cloister/factory-limits.js';
import { projectBudgetPeriod } from '../../../lib/cloister/factory-limits-gate.js';
import { getHold, type HoldRow, listOpenHolds, resolveHold } from '../../../lib/cloister/factory-limits-store.js';
import { getProjectSync } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const ROOT_ONLY = 'Budget holds can only be resumed by the operator';
const MAX_REASON_LENGTH = 500;

function noStore(response: HttpServerResponse.HttpServerResponse): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');
}

function json(data: unknown, status = 200): HttpServerResponse.HttpServerResponse {
  return noStore(jsonResponse(data, { status }));
}

/** The gate's answer, then a 403 unless the request carries a root credential. */
function rejectRequest(request: HttpServerRequest.HttpServerRequest, mutation: boolean): HttpServerResponse.HttpServerResponse | null {
  const authError = mutation ? rejectUnsafeDashboardMutationRequest(request) : rejectUnauthorizedDashboardRequest(request);
  if (authError) return noStore(authError);
  const kind = resolveRequestCredential(request)?.kind;
  return kind === 'internal-token' || kind === 'root-session' ? null : json({ error: ROOT_ONLY }, 403);
}

/**
 * D-14: a project hold is listed only while its period is current and the
 * project still has a budget block. An unreadable block keeps its holds listed
 * (they still block launches under the fallback period).
 */
export function isListedHold(hold: Pick<HoldRow, 'kind' | 'scopeKey'>, now: number, projectBudget: unknown): boolean {
  if (hold.kind !== 'project') return true;
  if (projectBudget === undefined) return false;
  const parsed = parseProjectBudget(projectBudget);
  const period = parsed.ok ? parsed.limits.period : projectBudgetPeriod(projectBudget);
  const keyDate = hold.scopeKey.slice(hold.scopeKey.lastIndexOf(':') + 1);
  return keyDate >= new Date(periodStart(period, now)).toISOString().slice(0, 10);
}

function wireHold(hold: HoldRow) {
  return {
    id: hold.id,
    issueId: hold.issueId,
    projectKey: hold.projectKey,
    scope: hold.kind,
    scopeKey: hold.scopeKey,
    reason: hold.reason,
    detail: hold.detail,
    createdAt: new Date(hold.createdAt).toISOString(),
  };
}

/** The rows `GET /api/budgets/holds` answers. */
export function listedBudgetHolds() {
  const now = Date.now();
  return listOpenHolds()
    .filter((hold) => isListedHold(hold, now, hold.kind === 'project' ? getProjectSync(hold.projectKey)?.budget : undefined))
    .map(wireHold);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = text ? JSON.parse(text) : {};
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

interface ResumeBody { add: BudgetAuditAdd; allowUnpriced: boolean; reason: string }

/** D-13 body: `{ add?: { usd?, minutes?, retries? }, allowUnpriced?, reason }`; an error string when malformed. */
export function parseResumeBody(body: Record<string, unknown>): ResumeBody | string {
  const extra = Object.keys(body).find((key) => !['add', 'allowUnpriced', 'reason'].includes(key));
  if (extra !== undefined) return `Unknown field: ${extra}`;
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 1 || reason.length > MAX_REASON_LENGTH) return `reason must be 1-${MAX_REASON_LENGTH} characters`;
  if (body.allowUnpriced !== undefined && typeof body.allowUnpriced !== 'boolean') return 'allowUnpriced must be a boolean';
  const add: BudgetAuditAdd = {};
  if (body.add !== undefined) {
    if (!isRecord(body.add)) return 'add must be an object';
    for (const [key, value] of Object.entries(body.add)) {
      if (key === 'usd') {
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 'add.usd must be a number greater than 0';
        add.usd = value;
      } else if (key === 'minutes' || key === 'retries') {
        if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return `add.${key} must be an integer greater than 0`;
        add[key] = value;
      } else {
        return `Unknown field: add.${key}`;
      }
    }
  }
  return { add, allowUnpriced: body.allowUnpriced === true, reason };
}

/** What each hold reason needs before it can be resumed; `null` when the body has it. */
function missingFor(reason: HoldReason, body: ResumeBody): string | null {
  switch (reason) {
    case 'spend-exhausted': return body.add.usd === undefined ? 'add.usd' : null;
    case 'time-exhausted': return body.add.minutes === undefined ? 'add.minutes' : null;
    case 'retries-exhausted': return body.add.retries === undefined ? 'add.retries' : null;
    case 'pricing-unknown': return body.allowUnpriced ? null : 'allowUnpriced';
    case 'limits-unreadable': return null;
  }
}

function grantsFor(body: ResumeBody): Grant[] {
  const grants: Grant[] = [];
  if (body.add.usd !== undefined) grants.push({ metric: 'usd', amount: body.add.usd });
  if (body.add.minutes !== undefined) grants.push({ metric: 'minutes', amount: body.add.minutes });
  if (body.add.retries !== undefined) grants.push({ metric: 'retries', amount: body.add.retries });
  if (body.allowUnpriced) grants.push({ metric: 'unpriced', amount: 1 });
  return grants;
}

const listHoldsRoute = HttpRouter.add('GET', '/api/budgets/holds', httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejected = rejectRequest(request, false);
  if (rejected) return rejected;
  return json({ holds: yield* Effect.sync(listedBudgetHolds) });
})));

const resumeHoldRoute = HttpRouter.add('POST', '/api/budgets/holds/:id/resume', httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejected = rejectRequest(request, true);
  if (rejected) return rejected;
  const by = resolveRequestCredential(request)?.kind === 'internal-token' ? 'operator:cli' as const : 'operator:dashboard' as const;
  const id = (yield* HttpRouter.params)['id'] ?? '';

  const hold = yield* Effect.sync(() => getHold(id));
  if (!hold) return json({ error: `Unknown budget hold ${id}` }, 404);
  if (hold.resolvedAt !== null) return json({ error: `Budget hold ${id} is already resolved` }, 409);

  const raw = parseJsonObject(yield* request.text);
  if (!raw) return json({ error: 'Body must be a JSON object' }, 400);
  const body = parseResumeBody(raw);
  if (typeof body === 'string') return json({ error: body }, 400);
  const missing = missingFor(hold.reason, body);
  if (missing) return json({ error: `A ${hold.reason} hold needs ${missing} to resume`, code: 'add-required' }, 400);

  // A failed append resolves to false: the route answers 500 and changes nothing.
  const audited = yield* Effect.promise(() => appendBudgetAudit({
    holdId: hold.id, scopeKey: hold.scopeKey, issueId: hold.issueId, reasons: [hold.reason],
    add: body.add, allowUnpriced: body.allowUnpriced, reason: body.reason, by,
  }).then(() => true, () => false));
  if (!audited) return json({ error: 'The budget audit log could not be written; nothing was changed' }, 500);

  const result = yield* Effect.sync(() => resolveHold(hold.id, grantsFor(body), by, body.reason, Date.now()));
  if (result.status === 'not-found') return json({ error: `Unknown budget hold ${id}` }, 404);
  if (result.status === 'already-resolved') return json({ error: `Budget hold ${id} is already resolved` }, 409);
  return json({ resolved: result.resolved, grants: result.grants });
})));

export const budgetsRouteLayer = Layer.mergeAll(listHoldsRoute, resumeHoldRoute);
