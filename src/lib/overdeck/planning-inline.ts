/**
 * What complete-planning checks and writes differently when a work agent
 * finalizes its own plan (the small path, PAN-7326). Split out of
 * planning-promotion.ts, which calls it before any promotion write.
 */
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { Effect } from 'effect';

import { hostGitEnv } from '../git/folder-git.js';
import { findSpecByIssue, writeSpecDocument } from '../pan-dir/specs.js';
import { asPanSpecDocument, type PanSpecDocument } from '../pan-dir/types.js';
import { inlinePlanPending, stagedOutsidePan, withinInlineLimit, withoutInlineTag } from '../planning/inline-plan.js';
import { isPreWorktreeMetadataOnlyDir } from '../workspace-manager/worktree-ops.js';
import { checkPlanWorkflow } from '../xbrief/factory-recipes-load.js';
import { findWorkspaceDraftPlan, readPlan } from '../xbrief/io.js';
import type { XBriefDocument } from '../xbrief/types.js';
import { resolveIssueProjectPath } from './issue-reads.js';
import { resolvePlanningWorkspaceGit } from './planning-workspace-git.js';

const execFileAsync = promisify(execFile);

export type InlineFinalizeCheck =
  | { ok: true; /** The plan is short enough to need no PRD. */ noPrd: boolean }
  | { ok: false; status: 409 | 422; error: string };

/** True when the body asks for an inline finalize and the issue's plan is still provisional. */
export async function inlineFinalizeAllowed(issueId: string, body: unknown): Promise<boolean> {
  if ((body as { inline?: unknown } | null)?.inline !== true) return false;
  const projectPath = resolveIssueProjectPath(issueId);
  return Boolean(projectPath) && await inlinePlanPending(join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`));
}

/** FR-11 and FR-12: every reason to refuse an inline finalize that must hold before anything is written. */
export async function checkInlineFinalize(issueId: string, workspacePath: string): Promise<InlineFinalizeCheck> {
  if (!workspacePath || !(await inlinePlanPending(workspacePath))) {
    return { ok: false, status: 409, error: `The plan of ${issueId} is already finalized` };
  }
  const draftPath = await Effect.runPromise(findWorkspaceDraftPlan(workspacePath, 'authored-first'));
  if (!draftPath) {
    return { ok: false, status: 422, error: 'Write .overdeck/spec.vbrief.json first; the current spec is only a provisional spec' };
  }
  const draft = await Effect.runPromise(readPlan(draftPath));
  if ((await checkPlanWorkflow(workspacePath, draft)).stamp?.resolved.operatorStartRequired) {
    return { ok: false, status: 409, error: `The workflow of ${issueId} needs an operator to start the work. Use pan start ${issueId} --plan auto` };
  }
  // The finalize commit takes the whole index of each repository it writes to.
  if (!isPreWorktreeMetadataOnlyDir(workspacePath)) {
    const git = await resolvePlanningWorkspaceGit(workspacePath, issueId);
    const staged = await stagedOutsidePan(workspacePath, async (dir) => {
      if (dir === workspacePath) return git.env;
      const access = await git.gitFor(dir);
      if (!access.run) throw new Error(access.reason);
      return access.env;
    });
    if (staged.length > 0) {
      return { ok: false, status: 409, error: `Files outside .pan/ are staged, and the plan commit would take them: ${staged.join(', ')}. Unstage them, then finalize again` };
    }
  }
  return { ok: true, noPrd: withinInlineLimit(draft) };
}

/** The spec as the running work agent needs it, so the trailer hash covers its final bytes. */
export function inlineSpecDocument(doc: XBriefDocument): PanSpecDocument {
  const spec = asPanSpecDocument(withoutInlineTag(doc), 'active');
  return { ...spec, plan: { ...spec.plan, status: 'running' } };
}

/**
 * Writes and commits the agent's plan through `promote`, and puts the provisional spec back when
 * that fails or leaves the spec uncommitted (a failed commit in a nested plan home only warns).
 * The marker is in the spec, so without this the agent could not finalize again.
 */
export async function promoteOrRestoreProvisional<T extends { specPath: string }>(
  issueId: string,
  workspacePath: string,
  promote: () => Promise<T>,
): Promise<T> {
  const spec = await Effect.runPromise(findSpecByIssue(workspacePath, issueId));
  if (!spec) throw new Error(`The provisional spec of ${issueId} is missing`);
  try {
    const result = await promote();
    const cwd = dirname(result.specPath);
    const env = await hostGitEnv(cwd);
    const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--', result.specPath], { cwd, encoding: 'utf-8', ...(env ? { env } : {}) });
    if (stdout.trim()) throw new Error(`the plan commit left ${result.specPath} uncommitted`);
    return result;
  } catch (error) {
    await Effect.runPromise(writeSpecDocument(workspacePath, spec.path, spec.document));
    throw error;
  }
}
