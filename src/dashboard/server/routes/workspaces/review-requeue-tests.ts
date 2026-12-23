/**
 * Re-dispatch the test role for an approved pull request whose checks are not
 * green. Moved out of `review-pipeline.ts`; `requestReviewGuarded` calls it.
 */
import { join } from 'node:path';

import { resolveProjectFromIssueSync } from '../../../../lib/projects.js';
import { recheckExternalReviewWorktree } from '../../../../lib/workspace-manager/external-review-worktree.js';

const errorMessage = (e: unknown): string | undefined => e instanceof Error ? e.message : undefined;

/** Never throws: a failed dispatch is logged, and `onDispatchFailed` gets the reason. */
export async function requeueTestsForApprovedPr(issueId: string, onDispatchFailed: (reason: string) => void): Promise<void> {
  try {
    const resolved = resolveProjectFromIssueSync(issueId);
    if (!resolved) {
      console.error(
        `[request-review] No project configured for ${issueId} — cannot spawn test role`
      );
    } else {
      // PAN-7003: checked again, because not every caller came through the request route.
      const external = await recheckExternalReviewWorktree(issueId);
      if (external && !external.ok) {
        onDispatchFailed(`Test dispatch refused: ${external.error}. ${external.hint}`);
        return;
      }
      const workspacePath = external?.checkout.path ?? join(
        resolved.projectPath,
        'workspaces',
        `feature-${issueId.toLowerCase()}`
      );
      // PAN-1048 R1: spawn the test role via the role primitive. Reactive
      // Cloister normally drives this on lifecycle transitions; this path
      // is a manual re-dispatch for an already-approved PR.
      const { spawnRun } = await import('../../../../lib/agents.js');
      const { resolveEffort } = await import('../../../../lib/agents/resolve-effort.js');
      const testEffort = resolveEffort({ role: 'test', issueId });
      if (testEffort.warning) console.warn(`[request-review] ${testEffort.warning}`);
      try {
        const testRun = await spawnRun(issueId, 'test', {
          workspace: workspacePath,
          ...(external ? { allowHost: true } : {}), // PAN-7003: no workspace stack belongs to it
          startedBy: 'dashboard:review-pipeline',
          effort: testEffort.effort,
          effortSource: testEffort.source,
        });
        console.log(
          `[request-review] Test role spawned for ${issueId} as ${testRun.id}`
        );
      } catch (testErr) {
        const msg = testErr instanceof Error ? testErr.message : String(testErr);
        console.error(
          `[request-review] Test role spawn failed for ${issueId}: ${msg}`
        );
        onDispatchFailed(`Test dispatch failed: ${msg}`);
      }
    }
  } catch (err: unknown) {
    console.warn(
      `[request-review] Failed to queue test role for ${issueId}: ${errorMessage(err)}`
    );
  }
}
