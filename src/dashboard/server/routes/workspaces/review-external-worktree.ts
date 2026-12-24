/**
 * The review routes' side of a worktree `pan start` did not create (PAN-7003):
 * which workspace a review reads, the re-check of a recorded worktree, and the
 * `workspace` and `branch` fields of a review request. The checks and the record
 * itself are in `lib/workspace-manager/external-review-worktree.ts`.
 */
import { existsSync } from 'node:fs';

import type { HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { requestReviewPipeline } from '../../../../lib/cloister/request-review-pipeline.js';
import { resolveProjectFromIssueSync } from '../../../../lib/projects.js';
import { recheckExternalReviewWorktree, recordExternalReviewWorktree } from '../../../../lib/workspace-manager/external-review-worktree.js';
import { externalReviewCheckout } from '../../../../lib/workspace-manager/issue-members.js';
import { rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from '../dashboard-auth.js';
import { membersMutationCaller } from '../issue-members.js';

/**
 * The recorded external worktree of the issue as a review route's workspace, or
 * null. It replaces the pipeline workspace in the review routes and in no other:
 * merge, clean and teardown keep resolving the pipeline workspace, because
 * Overdeck does not own this one.
 */
export function externalWorkspaceInfo(issueId: string): { exists: boolean; isRemote: false; localPath: string; externalBranch: string } | null {
  const external = externalReviewCheckout(issueId);
  return external && { exists: existsSync(external.path), isRemote: false, localPath: external.path, externalBranch: external.branch };
}

/** PAN-7003: the 409 for a recorded external worktree that is gone or changed branch, else null. */
export async function externalWorktreeRefusal(issueId: string): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const check = await recheckExternalReviewWorktree(issueId);
  if (!check || check.ok) return null;
  return { status: 409, body: { success: false, error: `Review refused: ${check.error}`, hint: check.hint, reason: check.reason } };
}

/** The callers that may attach member projects: the operator, or a conversation of the issue's own project. */
function mayChooseReviewWorktree(request: HttpServerRequest.HttpServerRequest, issueId: string): boolean {
  const caller = membersMutationCaller(resolveRequestCredential(request));
  return caller.kind === 'operator'
    || (caller.kind === 'conversation' && caller.projectKey !== null && caller.projectKey === resolveProjectFromIssueSync(issueId)?.projectKey);
}

/**
 * PAN-7003: the `workspace` and `branch` fields of a review request. Records
 * the worktree when both checks pass, and re-checks a recorded one when the
 * request names none. Null means "continue with the review"; anything else is
 * the whole answer.
 *
 * Naming a worktree needs the credential that attaching a member project needs,
 * although the plain request needs none. An isolated
 * agent may not name one at all: `isolatedAgentFence` and the forwarded verb
 * limit it to its own issue, but the folder could hold another issue's work.
 * Its plain re-request still reviews the worktree the operator recorded.
 */
export async function applyExternalWorktreeRequest(
  request: HttpServerRequest.HttpServerRequest,
  issueId: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> } | HttpServerResponse.HttpServerResponse | null> {
  const { workspace, branch } = (body ?? {}) as { workspace?: unknown; branch?: unknown };
  if (workspace === undefined && branch === undefined) return externalWorktreeRefusal(issueId);
  const refuse = (status: number, error: string, hint: string, reason: string) => ({ status, body: { success: false, error, hint, reason } });
  if (typeof workspace !== 'string' || !workspace || (branch !== undefined && (typeof branch !== 'string' || !branch))) {
    return refuse(400, '--branch needs --workspace, and both must be text', `Run pan review request ${issueId} --workspace <absolute path> [--branch <name>].`, 'invalid-input');
  }
  const unauthorized = rejectUnsafeDashboardMutationRequest(request);
  if (unauthorized) return unauthorized;
  if (!mayChooseReviewWorktree(request, issueId)) {
    return refuse(403, `Only the operator or a conversation of the project of ${issueId} can choose the worktree its reviews read`, 'Ask the operator to run pan review request with --workspace.', 'not-operator');
  }
  if (requestReviewPipeline.isInFlight(issueId)) {
    return refuse(409, `A review request for ${issueId} is already running`, 'Wait for it to finish, then ask again with --workspace.', 'already-running');
  }
  const check = await recordExternalReviewWorktree(issueId, { path: workspace, ...(branch ? { branch } : {}) });
  if (!check.ok) return refuse(check.reason === 'invalid-input' ? 400 : 409, `Review refused: ${check.error}`, check.hint, check.reason);
  console.log(`[request-review] ${issueId}: reviews read ${check.checkout.branch} in ${check.checkout.path}`);
  return null;
}
