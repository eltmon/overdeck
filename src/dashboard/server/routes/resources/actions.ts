/**
 * PAN-5845: the two routes of the resource action door (D1).
 *
 * `POST /api/resources/actions/preview` resolves, guards and describes the
 * request and returns a single-use confirm token; `POST
 * /api/resources/actions/execute` runs exactly the previewed items of that
 * token. The logic lives in `action-door.ts`; this module builds the default
 * deps and the handler table; handler modules (`agent-actions.ts`, and the
 * siblings' handlers) add catalog ids to it.
 *
 * D19: no per-route `validateOrigin()`. The CLI's internal-token
 * `callDashboard()` sends no Origin, and a cross-site page cannot read the
 * confirm token from a preview response, so execute does nothing for it. The
 * routes rely on the global request gates, like `teardown.ts`.
 */
import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { tryReadPipelineJournal } from '../../../../lib/cloister/pipeline-journal.js';
import { findWorkspacePath } from '../../../../lib/lifecycle/archive-planning.js';
import { resolveProjectFromIssueSync } from '../../../../lib/projects.js';
import { readMergeSlotHolders } from '../../../../lib/workspace/stack-merge-run.js';
import { jsonResponse } from '../../http-helpers.js';
import { getBackendPanes } from '../../services/backend-inventory.js';
import { httpHandler } from '../http-handler.js';
import {
  executeResourceActions,
  previewResourceActions,
  type ActionDoorDeps,
  type ResourceActionHandlers,
} from './action-door.js';
import { AGENT_ACTION_HANDLERS } from './agent-actions.js';
import { DISK_ACTION_HANDLERS } from './disk-actions.js';
import type { HeldResources } from './held-by-issue.js';
import { ensureFreshResourcesSnapshot, getLatestHeldResources } from './snapshot.js';

/** D4 step 3: the issue row's workspace, else the project's; throws when the project cannot be resolved. */
function defaultWorkspaceFor(issueId: string, held: HeldResources): string | undefined {
  const rowPath = held.issues.find((row) => row.issueId === issueId)?.workspacePath;
  if (rowPath) return rowPath;
  const project = resolveProjectFromIssueSync(issueId);
  if (!project) throw new Error(`no project is configured for ${issueId}`);
  return findWorkspacePath(project.projectPath, issueId.toLowerCase()) ?? undefined;
}

const DEFAULT_DEPS: ActionDoorDeps = {
  held: getLatestHeldResources,
  livePanes: getBackendPanes,
  mergeSlotHolders: readMergeSlotHolders,
  workspaceFor: defaultWorkspaceFor,
  readJournal: (workspacePath) => tryReadPipelineJournal(workspacePath),
  now: () => Date.now(),
  newToken: () => `ra-${randomUUID()}`,
};

let deps: ActionDoorDeps = DEFAULT_DEPS;

export function setResourceActionDepsForTests(partial: Partial<ActionDoorDeps>): void {
  deps = { ...DEFAULT_DEPS, ...partial };
}

export function resetResourceActionDepsForTests(): void {
  deps = DEFAULT_DEPS;
}

/** FR-11: one handler per catalog id. */
export const RESOURCE_ACTION_HANDLERS: ResourceActionHandlers = { ...AGENT_ACTION_HANDLERS, ...DISK_ACTION_HANDLERS };

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return text ? JSON.parse(text) as unknown : {};
  } catch {
    return {};
  }
});

/** PAN-6438: a stale held list could not be rebuilt, so no target is resolved from it. */
function staleHeldResponse() {
  return jsonResponse({ error: 'The Resources snapshot could not be refreshed; try again in a moment' }, { status: 503 });
}

export const postResourceActionPreviewRoute = HttpRouter.add(
  'POST',
  '/api/resources/actions/preview',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;
    // PAN-6438 FR-4: `pan resources …` never acts on a held list built while idle.
    if (!(yield* Effect.promise(() => ensureFreshResourcesSnapshot()))) return staleHeldResponse();
    const result = previewResourceActions(body, RESOURCE_ACTION_HANDLERS, deps);
    return jsonResponse(result.body, { status: result.status });
  })),
);

export const postResourceActionExecuteRoute = HttpRouter.add(
  'POST',
  '/api/resources/actions/execute',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;
    // PAN-6438: execute can run minutes after the preview, after the 90 s viewer window ended;
    // its re-checks read a held list no older than a preview's.
    if (!(yield* Effect.promise(() => ensureFreshResourcesSnapshot()))) return staleHeldResponse();
    const result = yield* executeResourceActions(body, RESOURCE_ACTION_HANDLERS, deps);
    return jsonResponse(result.body, { status: result.status });
  })),
);
