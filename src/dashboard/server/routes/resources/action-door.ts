/**
 * PAN-5845: the resource action door — the one guarded path every Resources
 * page action goes through (D1).
 *
 * Preview resolves each request item against the page's own held snapshot
 * (D2, D3), applies the handler's refusals (D6, D7) and the central,
 * deny-by-default merge refusal (D4), then stores the exact resolved item list
 * under a single-use confirm token (D8). Execute takes only that token,
 * re-checks each item against the live backend inventory, the snapshot class
 * (D21) and the merge refusal, and runs the items one at a time (D9).
 *
 * Handlers live in their own modules (`agent-actions.ts`) and import only
 * types from here; the routes (`actions.ts`) build the handler table, so
 * there is no import cycle (D16). This module never imports the routes or the
 * snapshot service: both reach it as injected deps.
 */
import { Cause, Effect } from 'effect';
import {
  isResourceActionId,
  RESOURCE_ACTION_CATALOG,
  type BackendPane,
  type ResourceActionExecuteItem,
  type ResourceActionExecuteResult,
  type ResourceActionId,
  type ResourceActionPreview,
  type ResourceActionRequestItem,
} from '@overdeck/contracts';

import type { PipelineJournalEntry } from '../../../../lib/cloister/pipeline-journal.js';
import { issueMerging } from '../../../../lib/workspace/stack-merge-run.js';
import type { EventStoreService } from '../../services/domain-services.js';
import type { HeldAgent, HeldResources } from './held-by-issue.js';

export const RESOURCE_ACTION_TOKEN_TTL_MS = 5 * 60 * 1000;
export const INVALID_TOKEN_ERROR = 'Invalid or expired confirmation token.';

export interface ResolvedActionItem {
  action: ResourceActionId;
  /** Unique per preview: the pane id for pane actions, the breakdown entry id for disk actions (PAN-5846). */
  targetId: string;
  /** null when the target is not a terminal pane. */
  paneId: string | null;
  agentId: string | null;
  issueId: string | null;
  conversationName: string | null;
  label: string;
  ramBytes: number | null;
  /** Bytes on disk this item frees; null when it frees no disk. */
  diskBytes: number | null;
  lastActivity: string | null;
  /** Where the target was listed at preview (D21); null for a non-pane target. */
  targetClass: 'live' | 'finished' | null;
  /** Set by the handler (D6, D7) or by the door's merge guard (D4). */
  refusal: string | null;
}

/** A request target that the Resources page does not show (D2): HTTP 404. */
export class TargetNotShownError extends Error {}

export type ResourceActionExecuteOutcome = { outcome: 'done' } | { outcome: 'failed'; error: string };

/** What a handler's recheckTarget found at execute for a non-pane item. */
export type ResourceActionRecheck = 'ok' | 'gone' | { refusal: string };

export interface ResourceActionHandler {
  /** Expand one request item from the page's held snapshot. Throws TargetNotShownError when the target is not on the page. */
  resolve(item: ResourceActionRequestItem, held: HeldResources): ResolvedActionItem[];
  title(items: readonly ResolvedActionItem[], held: HeldResources): string;
  confirmLabel(items: readonly ResolvedActionItem[]): string;
  whatHappens(items: readonly ResolvedActionItem[], held: HeldResources): string[];
  /** Called at execute for each item whose paneId is null. 'gone' when the target vanished; a refusal when it must not run now. */
  recheckTarget?(item: ResolvedActionItem, held: HeldResources | null): Effect.Effect<ResourceActionRecheck>;
  execute(item: ResolvedActionItem, held: HeldResources | null): Effect.Effect<ResourceActionExecuteOutcome, never, EventStoreService>;
}

export type ResourceActionHandlers = Readonly<Partial<Record<ResourceActionId, ResourceActionHandler>>>;

export interface ActionDoorDeps {
  held: () => HeldResources | null;
  livePanes: () => Promise<readonly BackendPane[]>;
  mergeSlotHolders: () => ReadonlySet<string> | null;
  /** D4 step 3: workspace path, `undefined` when no workspace dir exists; throws when the project cannot be resolved. */
  workspaceFor: (issueId: string, held: HeldResources) => string | undefined;
  readJournal: (workspacePath: string) => PipelineJournalEntry[] | null;
  now: () => number;
  newToken: () => string;
}

interface StoredToken {
  items: ResolvedActionItem[];
  expiresAt: number;
}

const tokens = new Map<string, StoredToken>();

export function resetResourceActionTokensForTests(): void {
  tokens.clear();
}

/** D4: the merge refusal for one issue, or null when no merge run can be in progress. Deny by default. */
export function mergeRefusal(issueId: string, held: HeldResources, deps: ActionDoorDeps): string | null {
  const issue = issueId.toUpperCase();
  const inProgress = `Refused: a merge run is in progress for ${issue} (#5834)`;
  const slotHolders = deps.mergeSlotHolders();
  if (slotHolders === null) {
    return `Refused: the merge queue cannot be read, so a merge run for ${issue} cannot be ruled out`;
  }
  if (slotHolders.has(issue)) return inProgress;
  let workspacePath: string | undefined;
  try {
    workspacePath = deps.workspaceFor(issue, held);
  } catch {
    return `Refused: cannot find ${issue}'s project, so a merge run cannot be ruled out`;
  }
  // The journal lives in the workspace; no workspace means no merge run can proceed.
  const journal = workspacePath === undefined ? [] : deps.readJournal(workspacePath);
  if (journal === null) {
    return `Refused: ${issue}'s pipeline journal cannot be read, so a merge run cannot be ruled out`;
  }
  return issueMerging({ issueId: issue, slotHolders, journal, nowMs: deps.now() }) ? inProgress : null;
}

export type ResourceActionPreviewResponse =
  | { status: 200; body: ResourceActionPreview }
  | { status: 400 | 404 | 503; body: { error: string } };

function badRequest(error: string): ResourceActionPreviewResponse {
  return { status: 400, body: { error } };
}

function parseRequestItems(request: unknown, handlers: ResourceActionHandlers): ResourceActionRequestItem[] | ResourceActionPreviewResponse {
  const items = typeof request === 'object' && request !== null ? (request as { items?: unknown }).items : undefined;
  if (!Array.isArray(items) || items.length === 0) return badRequest('items must be a non-empty array');
  const parsed: ResourceActionRequestItem[] = [];
  for (const raw of items) {
    const action = typeof raw === 'object' && raw !== null ? (raw as { action?: unknown }).action : undefined;
    if (!isResourceActionId(action) || !handlers[action]) {
      return badRequest(`Unknown resource action: ${typeof action === 'string' ? action : String(action)}`);
    }
    const target = (raw as { target?: unknown }).target;
    if (RESOURCE_ACTION_CATALOG[action].takesTarget) {
      if (typeof target !== 'string' || target.trim() === '') return badRequest(`${action} needs a target`);
      parsed.push({ action, target: target.trim() });
    } else {
      parsed.push({ action });
    }
  }
  return parsed;
}

function purgeExpiredTokens(nowMs: number): void {
  for (const [token, stored] of tokens) {
    if (stored.expiresAt <= nowMs) tokens.delete(token);
  }
}

/** FR-1: resolve, guard and describe the request; store the runnable items under a confirm token. */
export function previewResourceActions(request: unknown, handlers: ResourceActionHandlers, deps: ActionDoorDeps): ResourceActionPreviewResponse {
  const requestItems = parseRequestItems(request, handlers);
  if (!Array.isArray(requestItems)) return requestItems;
  const held = deps.held();
  if (!held) return { status: 503, body: { error: 'Resources snapshot is warming' } };

  const resolved: ResolvedActionItem[] = [];
  const seenTargets = new Set<string>();
  try {
    for (const requestItem of requestItems) {
      for (const item of handlers[requestItem.action]!.resolve(requestItem, held)) {
        // One target is acted on once, even when two request items name it.
        if (seenTargets.has(item.targetId)) continue;
        seenTargets.add(item.targetId);
        resolved.push(item);
      }
    }
  } catch (error) {
    if (error instanceof TargetNotShownError) return { status: 404, body: { error: error.message } };
    throw error;
  }

  // D4: merge refusals are final before any handler text is built (WI-4 counts them).
  const refusalByIssue = new Map<string, string | null>();
  for (const item of resolved) {
    if (!item.issueId || item.refusal !== null) continue;
    if (!refusalByIssue.has(item.issueId)) refusalByIssue.set(item.issueId, mergeRefusal(item.issueId, held, deps));
    item.refusal = refusalByIssue.get(item.issueId) ?? null;
  }

  const groups = new Map<ResourceActionId, ResolvedActionItem[]>();
  for (const requestItem of requestItems) if (!groups.has(requestItem.action)) groups.set(requestItem.action, []);
  for (const item of resolved) groups.get(item.action)?.push(item);

  let title: string;
  let confirmLabel: string;
  let whatHappens: string[];
  if (groups.size === 1) {
    const [action, items] = [...groups][0]!;
    const handler = handlers[action]!;
    title = handler.title(items, held);
    confirmLabel = handler.confirmLabel(items);
    whatHappens = handler.whatHappens(items, held);
  } else {
    title = `${resolved.length} actions`;
    confirmLabel = `Run ${resolved.length} actions`;
    whatHappens = [...groups].flatMap(([action, items]) => handlers[action]!.whatHappens(items, held));
  }

  const runnable = resolved.filter((item) => item.refusal === null);
  const nowMs = deps.now();
  purgeExpiredTokens(nowMs);
  let confirmToken: string | null = null;
  let expiresAt: string | null = null;
  if (runnable.length > 0) {
    confirmToken = deps.newToken();
    const expiresAtMs = nowMs + RESOURCE_ACTION_TOKEN_TTL_MS;
    tokens.set(confirmToken, { items: resolved.map((item) => ({ ...item })), expiresAt: expiresAtMs });
    expiresAt = new Date(expiresAtMs).toISOString();
  }

  return {
    status: 200,
    body: {
      title,
      confirmLabel,
      items: resolved.map((item) => ({
        action: item.action,
        targetId: item.targetId,
        paneId: item.paneId,
        label: item.label,
        refusal: item.refusal,
        ramBytes: item.ramBytes,
        diskBytes: item.diskBytes,
        lastActivity: item.lastActivity,
      })),
      whatHappens,
      ramBytesFreed: runnable.reduce((sum, item) => sum + (item.ramBytes ?? 0), 0),
      // A non-pane target holds no RAM, so it is never "not measured".
      unmeasuredCount: runnable.filter((item) => item.paneId !== null && item.ramBytes === null).length,
      diskBytesFreed: runnable.reduce((sum, item) => sum + (item.diskBytes ?? 0), 0),
      confirmToken,
      expiresAt,
    },
  };
}

function heldClassOf(paneId: string, held: HeldResources): 'live' | 'finished' | null {
  const byPane = (agent: HeldAgent) => agent.paneId === paneId;
  if (held.finished.some(byPane)) return 'finished';
  if (held.conversations.some(byPane) || held.issues.some((row) => row.liveAgents.some(byPane))) return 'live';
  return null;
}

/** D2, D21, D4 at execute: why this stored pane item must not run now, or null. */
function executeRefusal(item: ResolvedActionItem, paneId: string, pane: BackendPane, held: HeldResources | null, deps: ActionDoorDeps): string | null {
  const lostClass = item.targetClass === 'finished' ? 'Refused: no longer finished' : 'Refused: no longer live';
  if (!held) return lostClass;
  if (heldClassOf(paneId, held) !== item.targetClass) return lostClass;
  if (item.targetClass === 'finished' && pane.state !== 'idle' && pane.state !== 'done') {
    return 'Refused: it started working again';
  }
  return item.issueId ? mergeRefusal(item.issueId, held, deps) : null;
}

export type ResourceActionExecuteResponse =
  | { status: 200; body: ResourceActionExecuteResult }
  | { status: 422; body: { error: string } };

/** FR-2: run exactly the previewed items of one confirm token, one at a time (D8, D9). */
export function executeResourceActions(
  request: unknown,
  handlers: ResourceActionHandlers,
  deps: ActionDoorDeps,
): Effect.Effect<ResourceActionExecuteResponse, never, EventStoreService> {
  return Effect.gen(function* () {
    const token = typeof request === 'object' && request !== null ? (request as { confirmToken?: unknown }).confirmToken : undefined;
    const stored = typeof token === 'string' ? tokens.get(token) : undefined;
    if (typeof token === 'string') tokens.delete(token);
    if (!stored || stored.expiresAt <= deps.now()) return { status: 422, body: { error: INVALID_TOKEN_ERROR } } as const;

    const livePanes = yield* Effect.promise(() => deps.livePanes());
    const held = deps.held();
    const results: ResourceActionExecuteItem[] = [];
    for (const item of stored.items) {
      const base = { action: item.action, targetId: item.targetId, paneId: item.paneId, label: item.label };
      if (item.refusal !== null) {
        results.push({ ...base, outcome: 'refused', error: item.refusal });
        continue;
      }
      const handler = handlers[item.action];
      if (item.paneId !== null) {
        const paneId = item.paneId;
        const pane = livePanes.find((candidate) => candidate.id === paneId);
        if (!pane || pane.state === 'exited' || pane.agentId !== item.agentId) {
          results.push({ ...base, outcome: 'gone' });
          continue;
        }
        const refusal = executeRefusal(item, paneId, pane, held, deps);
        if (refusal !== null) {
          results.push({ ...base, outcome: 'refused', error: refusal });
          continue;
        }
      } else {
        // PAN-5846 D2: a non-pane target is re-checked by its handler; no hook means deny.
        if (!handler?.recheckTarget) {
          results.push({ ...base, outcome: 'refused', error: 'Refused: this target cannot be checked again' });
          continue;
        }
        const recheck = yield* handler.recheckTarget(item, held).pipe(
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause);
            return Effect.succeed<ResourceActionRecheck>({
              refusal: `Refused: the target could not be checked again (${error instanceof Error ? error.message : String(error)})`,
            });
          }),
        );
        if (recheck === 'gone') {
          results.push({ ...base, outcome: 'gone' });
          continue;
        }
        if (recheck !== 'ok') {
          results.push({ ...base, outcome: 'refused', error: recheck.refusal });
          continue;
        }
        if (item.issueId) {
          const refusal = held === null ? 'Refused: Resources snapshot is warming' : mergeRefusal(item.issueId, held, deps);
          if (refusal !== null) {
            results.push({ ...base, outcome: 'refused', error: refusal });
            continue;
          }
        }
      }
      if (!handler) {
        results.push({ ...base, outcome: 'failed', error: `Unknown resource action: ${item.action}` });
        continue;
      }
      // D9: a handler defect is this item's failure, never the end of the run.
      const outcome = yield* handler.execute(item, held).pipe(
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause);
          return Effect.succeed<ResourceActionExecuteOutcome>({
            outcome: 'failed',
            error: error instanceof Error ? error.message : String(error),
          });
        }),
      );
      results.push(outcome.outcome === 'done' ? { ...base, outcome: 'done' } : { ...base, outcome: 'failed', error: outcome.error });
    }

    const previewRunnable = stored.items.filter((item) => item.refusal === null);
    const ok = previewRunnable.every((item) => results.find((result) => result.targetId === item.targetId)?.outcome === 'done');
    return { status: 200, body: { ok, items: results } } as const;
  });
}
