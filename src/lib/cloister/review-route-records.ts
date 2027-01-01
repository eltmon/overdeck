/**
 * PAN-7867: the durable record of review routing, in `overdeck.db`.
 *
 * - `review_route_decisions`: one row per decision, written at dispatch: which
 *   mode it got, which reviewer roles ran and which did not, and the rule that
 *   chose it.
 * - `review_route_outcomes`: at most one row per decision, written when the
 *   dashboard receives the verdict of its run.
 *
 * Elapsed time and cost are worked out when somebody reads, because usage often
 * arrives after the verdict.
 *
 * The rows are append-only history for people to read. No pipeline, review or
 * merge code reads them (merges trust `review_run_records`), and a write never
 * throws and never changes a dispatch. No row holds a prompt, review text, a
 * note or a secret.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { configuredReviewMode, type ReviewMode } from '../config-yaml.js';
import { resolveTrustedWorkspaceRepoRoots } from '../git/trusted-git-env.js';
import { snapshotWorkspaceHeads } from '../git-utils.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { redactSensitiveText } from '../secret-redaction.js';
import { PAN_DIRNAME } from '../pan-dir/types.js';
import { targetRefOf } from '../projects/stays-local.js';
import { readPipelineJournal } from './pipeline-journal.js';
import { getDiffBase } from './review-context.js';
import { reviewProjectDir } from './review-settings.js';
import {
  describeReviewRoute,
  REVIEW_ROUTE_POLICY_VERSION,
  reviewRouteRoles,
  reviewRouteRule,
  type ReviewRouteCost,
  type ReviewRouteMode,
  type ReviewRouteOutcome,
  type ReviewRouteRole,
  type ReviewRouteRule,
  type ReviewRouteView,
} from './review-route.js';

const PLAN_ITEM_GIT_TIMEOUT_MS = 10_000;
/** An `Item:` line of a commit body. The id has no dot, which leaves out `<item>.acN`. */
const PLAN_ITEM_LINE = /^Item: ([A-Za-z0-9][A-Za-z0-9_-]{0,79})$/gm;

/** The plan items the reviewed commits name, oldest first; null when git could not be read. */
async function reviewedPlanItems(issueId: string, workspace: string): Promise<string[] | null> {
  try {
    const items = new Set<string>();
    for (const root of await resolveTrustedWorkspaceRepoRoots(issueId, workspace)) {
      const base = await getDiffBase(root.dir, root.targetBranch, root.gitEnv, targetRefOf(issueId, root.targetBranch));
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
      configuredReviewMode(reviewProjectDir(input.issueId)),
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

interface DecisionRow {
  id: number;
  issue_id: string;
  run_id: string | null;
  commit_ref: string | null;
  mode: string;
  rule: string;
  policy_version: number;
  chosen_roles: string;
  skipped_roles: string;
  plan_items: string | null;
  workspace_path: string;
  decided_at: number;
}

const MAX_REPORT_BYTES = 1024 * 1024;

/** SHA-256 and size of a role's report; the text itself can quote code and secrets, so it is never stored. */
function reportDigest(reviewDir: string, role: ReviewRouteRole): ReviewRouteOutcome['reports'][number] {
  try {
    const path = join(reviewDir, role === 'combined' ? 'review.md' : `${role}.md`);
    // Not a link or a pipe: the agent that writes this folder could make the read leave it, or never end.
    const file = lstatSync(path);
    if (file.isFile() && file.size <= MAX_REPORT_BYTES) {
      const content = readFileSync(path);
      return { role, sha256: createHash('sha256').update(content).digest('hex'), bytes: content.length };
    }
  } catch {
    // Missing or unreadable: the null digests say so.
  }
  return { role, sha256: null, bytes: null };
}

/** Origin and path of an https address, without user, query or fragment; else null. */
function plainHttpsUrl(url: string | null | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  const { protocol, origin, pathname } = new URL(url);
  return protocol === 'https:' ? `${origin}${pathname}` : null;
}

/**
 * Close the decision of a review run with its verdict, from the journal entry
 * the dashboard receives. The verdict joins the newest decision of its run made
 * before it; a decision takes one outcome, so a replayed entry adds nothing.
 * Reads only `verdict`, `runId` and `subRole` of the entry: the other fields
 * hold review text. Synchronous, so the row is there when the browser reads the
 * timeline on the same event. Never throws.
 */
export function recordReviewRouteOutcome(
  entry: { type: string; issueId: string; at?: string; data?: Record<string, unknown> },
  prUrl: string | null | undefined,
): void {
  const { verdict, runId, subRole } = entry.data ?? {};
  if (entry.type !== 'review.verdict' || (verdict !== 'APPROVED' && verdict !== 'CHANGES_REQUESTED')) return;
  if (typeof runId !== 'string' || (subRole && subRole !== 'review')) return;
  try {
    const verdictAt = Date.parse(entry.at ?? '');
    if (!Number.isFinite(verdictAt)) return;
    const db = getOverdeckDatabase();
    const decision = db.prepare(
      'SELECT * FROM review_route_decisions WHERE issue_id = ? AND run_id = ? AND decided_at <= ? ORDER BY id DESC LIMIT 1',
    ).get<DecisionRow>(entry.issueId.toUpperCase(), runId, verdictAt);
    if (!decision || db.prepare('SELECT 1 FROM review_route_outcomes WHERE decision_id = ?').get(decision.id)) return;
    // Overdeck holds a verdict until verification passes; that wait is not review time.
    const held = readPipelineJournal(decision.workspace_path).findLast((other) => {
      const at = Date.parse(other.at);
      return other.type === 'review.verdict-held' && other.data?.['runId'] === runId && at >= decision.decided_at && at <= verdictAt;
    });
    const reviewDir = join(decision.workspace_path, PAN_DIRNAME, 'review', runId);
    const reports = (JSON.parse(decision.chosen_roles) as ReviewRouteRole[]).map((role) => reportDigest(reviewDir, role));
    db.prepare(`
      INSERT OR IGNORE INTO review_route_outcomes (decision_id, verdict, reviewer_done_at, verdict_at, reports, pr_url)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(decision.id, verdict, held ? Date.parse(held.at) : verdictAt, verdictAt, JSON.stringify(reports), plainHttpsUrl(prUrl));
  } catch (error) {
    console.warn(`[review-route] Could not record the review outcome of ${entry.issueId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** What the reviewers of a decision used from `startMs` until `endMs`, the time of the issue's next decision. */
function reviewRouteCost(issueId: string, roles: readonly ReviewRouteRole[], startMs: number, endMs: number): ReviewRouteCost {
  const usage = getOverdeckDatabase().prepare(`
    WITH calls AS (
      SELECT cost, source_file IS 'subscription-covered' AS covered,
        cost IS NULL OR (cost = 0 AND COALESCE(input, 0) + COALESCE(output, 0) + COALESCE(cache_read, 0) + COALESCE(cache_write, 0) > 0) AS unpriced
      FROM cost_events WHERE agent_id = ? AND ts >= ? AND ts < ?
    )
    SELECT COUNT(*) AS calls, COALESCE(SUM(unpriced), 0) AS unpriced,
      COALESCE(SUM(CASE WHEN covered THEN 0 ELSE cost END), 0) AS billed,
      COALESCE(SUM(CASE WHEN covered THEN cost ELSE 0 END), 0) AS covered
    FROM calls
  `);
  const total = { billed: 0, covered: 0, priced: 0, unpriced: 0 };
  const rolesWithoutUsage: ReviewRouteRole[] = [];
  for (const role of roles) {
    const agentId = `agent-${issueId.toLowerCase()}-review${role === 'combined' || role === 'synthesis' ? '' : `-${role}`}`;
    const row = usage.get<{ calls: number; unpriced: number; billed: number; covered: number }>(agentId, startMs, endMs)!;
    if (row.calls === 0) rolesWithoutUsage.push(role);
    total.billed += row.billed;
    total.covered += row.covered;
    total.priced += row.calls - row.unpriced;
    total.unpriced += row.unpriced;
  }
  return {
    billedUsd: total.priced > 0 ? total.billed : null,
    coveredUsd: total.priced > 0 ? total.covered : null,
    unpricedCalls: total.unpriced,
    rolesWithoutUsage,
  };
}

/** Every recorded review route of an issue, oldest first. Needs no workspace. Throws when the database cannot be read. */
export function listReviewRoutes(issueId: string): ReviewRouteView[] {
  const rows = getOverdeckDatabase().prepare(`
    SELECT d.*, o.verdict, o.reviewer_done_at, o.verdict_at, o.reports, o.pr_url
    FROM review_route_decisions d LEFT JOIN review_route_outcomes o ON o.decision_id = d.id
    WHERE d.issue_id = ? ORDER BY d.id
  `).all<DecisionRow & { verdict: string | null; reviewer_done_at: number; verdict_at: number; reports: string; pr_url: string | null }>(issueId.toUpperCase());
  return rows.map((row, index) => {
    const chosenRoles = JSON.parse(row.chosen_roles) as ReviewRouteRole[];
    const next = rows[index + 1];
    return {
      id: row.id,
      issueId: row.issue_id,
      runId: row.run_id,
      commitRef: row.commit_ref,
      mode: row.mode as ReviewRouteMode,
      rule: row.rule as ReviewRouteRule,
      policyVersion: row.policy_version,
      chosenRoles,
      skippedRoles: JSON.parse(row.skipped_roles) as ReviewRouteRole[],
      planItems: row.plan_items === null ? null : JSON.parse(row.plan_items) as string[],
      decidedAt: row.decided_at,
      outcome: row.verdict === null ? null : {
        verdict: row.verdict as ReviewRouteOutcome['verdict'],
        reviewerDoneAt: row.reviewer_done_at,
        verdictAt: row.verdict_at,
        reports: JSON.parse(row.reports) as ReviewRouteOutcome['reports'],
        prUrl: row.pr_url,
      },
      elapsedMs: row.verdict === null ? null : row.reviewer_done_at - row.decided_at,
      superseded: next !== undefined,
      cost: reviewRouteCost(row.issue_id, chosenRoles, row.decided_at, next?.decided_at ?? Number.MAX_SAFE_INTEGER),
    };
  });
}

/** The newest routing decision of an issue, as other records name it; null when there is none. */
export function reviewRouteRef(issueId: string): string | null {
  const row = getOverdeckDatabase().prepare('SELECT MAX(id) AS id FROM review_route_decisions WHERE issue_id = ?').get<{ id: number | null }>(issueId.toUpperCase());
  return row?.id == null ? null : `review-route:${row.id}`;
}

/** What a reference of `reviewRouteRef` stands for, in the words of the issue history. Null when it is gone. */
export function describeReviewRouteRef(issueId: string, ref: string): string | null {
  const view = listReviewRoutes(issueId).find(({ id }) => `review-route:${id}` === ref);
  return view ? describeReviewRoute(view).decision : null;
}
