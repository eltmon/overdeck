/**
 * PAN-7867: the durable record of review routing, in `overdeck.db`
 * (`review_route_decisions`). One row per decision: which mode a dispatch got,
 * which reviewer roles ran and which did not, and the rule that chose it.
 *
 * The rows are append-only history for people to read. No pipeline, review or
 * merge code reads them (merges trust `review_run_records`), and a write never
 * throws and never changes a dispatch. No row holds a prompt, review text, a
 * note or a secret.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { configuredReviewMode, type ReviewMode } from '../config-yaml.js';
import { resolveTrustedWorkspaceRepoRoots } from '../git/trusted-git-env.js';
import { snapshotWorkspaceHeads } from '../git-utils.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { redactSensitiveText } from '../secret-redaction.js';
import { getDiffBase } from './review-context.js';
import {
  REVIEW_ROUTE_POLICY_VERSION,
  reviewRouteRoles,
  reviewRouteRule,
  type ReviewRouteMode,
} from './review-route.js';

const PLAN_ITEM_GIT_TIMEOUT_MS = 10_000;
/** An `Item:` line of a commit body. The id has no dot, which leaves out `<item>.acN`. */
const PLAN_ITEM_LINE = /^Item: ([A-Za-z0-9][A-Za-z0-9_-]{0,79})$/gm;

/** The plan items the reviewed commits name, oldest first; null when git could not be read. */
async function reviewedPlanItems(issueId: string, workspace: string): Promise<string[] | null> {
  try {
    const items = new Set<string>();
    for (const root of await resolveTrustedWorkspaceRepoRoots(issueId, workspace)) {
      const base = await getDiffBase(root.dir, root.targetBranch, root.gitEnv);
      const { stdout } = await promisify(execFile)('git', ['log', '--reverse', '--format=%B', `${base}..HEAD`], {
        cwd: root.dir,
        env: root.gitEnv,
        encoding: 'utf-8',
        timeout: PLAN_ITEM_GIT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      });
      for (const [, item] of stdout.matchAll(PLAN_ITEM_LINE)) {
        if (redactSensitiveText(item!) === item) items.add(item!);
      }
    }
    return [...items];
  } catch {
    return null;
  }
}

/**
 * Record why a dispatch got its route. Never throws. Adds no row while the
 * issue's newest decision is the same one (commit, run, mode and rule) and has
 * no outcome yet: a relaunched lane, a retry after a failed start and a
 * repeated `none` or `deft` dispatch are tries of one decision.
 */
export async function recordReviewRouteDecision(input: {
  issueId: string;
  workspace: string;
  mode: ReviewRouteMode;
  runId?: string;
  /** The mode the caller asked for, when it asked for one. */
  requestedMode?: ReviewMode;
  reviewKind?: 'feature' | 'strike';
}): Promise<void> {
  try {
    const issueId = input.issueId.toUpperCase();
    const [configured, commitRef, planItems] = await Promise.all([
      configuredReviewMode(),
      snapshotWorkspaceHeads(input.issueId, input.workspace).then((heads) => heads?.trim() || null, () => null),
      reviewedPlanItems(input.issueId, input.workspace),
    ]);
    const rule = reviewRouteRule({ ...input, configured });
    const roles = reviewRouteRoles(input.mode);
    const runId = input.runId ?? null;
    // One statement, so two dispatches at once cannot both miss the other's row.
    getOverdeckDatabase().prepare(`
      INSERT INTO review_route_decisions
        (issue_id, run_id, commit_ref, mode, rule, policy_version, chosen_roles, skipped_roles, plan_items, workspace_path, decided_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM review_route_decisions d
        WHERE d.id = (SELECT MAX(id) FROM review_route_decisions WHERE issue_id = ?)
          AND d.run_id IS ? AND d.commit_ref IS ? AND d.mode = ? AND d.rule = ?
          AND NOT EXISTS (SELECT 1 FROM review_route_outcomes o WHERE o.decision_id = d.id)
      )
    `).run(
      issueId, runId, commitRef, input.mode, rule, REVIEW_ROUTE_POLICY_VERSION,
      JSON.stringify(roles.chosen), JSON.stringify(roles.skipped), planItems && JSON.stringify(planItems),
      input.workspace, Date.now(),
      issueId, runId, commitRef, input.mode, rule,
    );
  } catch (error) {
    console.warn(`[review-route] Could not record the review route of ${input.issueId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
