/**
 * PAN-3202 / PAN-4618 / PAN-5663: the later-green-default-branch-run fallback
 * evidence form for DoD row 6 (main verification), serving both the named
 * required-check-list mode and the all-checks mode. Split out of dod-gate.ts
 * to keep it under the file-size guard (never raise
 * `scripts/file-size-allowlist.txt`).
 */
import type { CommitCheckRuns } from '../overdeck/pull-requests.js';
import type { LifecycleContext } from './types.js';
import { allChecksGreen, allChecksPrimaryObserved, MAIN_VERIFY_SETTING_HINT, ranCheckNames } from './dod-main-verify-checks.js';

/**
 * PAN-3202: how many CI-bearing default-branch heads above the merge commit are
 * probed for the later-green-run evidence form. The tip of main is often mid-CI,
 * so a single candidate would usually read as pending; five reaches back far
 * enough to find the newest concluded green head without turning one row into a
 * check-run storm.
 */
export const LATER_GREEN_CANDIDATE_LIMIT = 5;

/**
 * PAN-4618: most default-branch commits are bookkeeping pushes (`.pan/**`,
 * `.overdeck/memory/**`) that CI skips entirely, so they carry no CI run and
 * are skipped for free rather than spending the probe budget above. 50 reaches
 * past a long run of bookkeeping commits to find five that actually ran CI.
 */
export const LATER_GREEN_SCAN_LIMIT = 50;

/**
 * PAN-3202: the fallback evidence form for DoD row 6. When a merge lands inside a
 * red-main window, the merge commit's own check-runs can never turn green, so the
 * row was permanently unsatisfiable even after main went green hundreds of times
 * with the commit included. A later default-branch head whose check-runs all
 * concluded green, and which contains the merge commit, is strictly stronger
 * evidence than the original run: it proves main is healthy *with* the merge in it,
 * which is exactly what "verified on main" means. Row 7 (deploy) already reasons
 * this way through the same containment relation.
 */
export function requiredChecksOutcome(checks: CommitCheckRuns, required: string[]): {
  missing: string[];
  unsuccessful: string[];
} {
  return {
    missing: required.filter(check => !checks.names.includes(check)),
    unsuccessful: required.filter(check => checks.names.includes(check) && !checks.successful.includes(check)),
  };
}

export function hasRequiredChecksGreen(checks: CommitCheckRuns, required: string[]): boolean {
  const outcome = requiredChecksOutcome(checks, required);
  return outcome.missing.length === 0 && outcome.unsuccessful.length === 0;
}

/** PAN-5663: how row 6 judges one commit — a named required list, or all-checks mode. */
export type MainVerifyRule =
  | { mode: 'named'; required: string[] }
  | { mode: 'all'; ranOnMerge: string[] };

/** The commit carries a CI run this rule can judge; otherwise it is skipped for free. */
export function carriesCiRun(checks: CommitCheckRuns, rule: MainVerifyRule): boolean {
  return rule.mode === 'named'
    ? requiredChecksOutcome(checks, rule.required).missing.length === 0
    : ranCheckNames(checks).length > 0 && rule.ranOnMerge.every(name => checks.names.includes(name));
}

export function ruleGreen(checks: CommitCheckRuns, rule: MainVerifyRule): boolean {
  return rule.mode === 'named' ? hasRequiredChecksGreen(checks, rule.required) : allChecksGreen(checks);
}

export interface LaterGreenDeps {
  readCheckRuns: (ctx: LifecycleContext, commit: string) => Promise<CommitCheckRuns>;
  readContainingDefaultBranchCommits: (ctx: LifecycleContext, mergeCommit: string) => Promise<string[]>;
  /** PAN-6591: a green candidate counts only when this resolves true; absent = no provenance check. */
  confirmMainProvenance?: (ctx: LifecycleContext, mergeCommit: string, sha: string) => Promise<boolean>;
}

export async function findLaterGreenDefaultBranchRun(
  ctx: LifecycleContext,
  mergeCommit: string,
  rule: MainVerifyRule,
  deps: LaterGreenDeps,
): Promise<{ run: { sha: string; total: number } | null; note: string }> {
  let candidates: string[];
  try {
    candidates = await deps.readContainingDefaultBranchCommits(ctx, mergeCommit);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { run: null, note: `later-run evidence unavailable: ${message}` };
  }

  let probed = 0;
  let unproven = 0;
  for (const sha of candidates.slice(0, LATER_GREEN_SCAN_LIMIT)) {
    if (probed >= LATER_GREEN_CANDIDATE_LIMIT) break;
    try {
      const checks = await deps.readCheckRuns(ctx, sha);
      // PAN-4618: a commit missing a required check carries no CI run (a
      // bookkeeping push) and is no evidence either way — skip it for free.
      if (!carriesCiRun(checks, rule)) continue;
      probed += 1;
      if (ruleGreen(checks, rule)) {
        if (deps.confirmMainProvenance && !(await deps.confirmMainProvenance(ctx, mergeCommit, sha))) {
          unproven += 1;
          continue;
        }
        return { run: { sha, total: checks.total }, note: '' };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { run: null, note: `later-run evidence unavailable: ${message}` };
    }
  }
  const unprovenNote = unproven > 0 ? `; ${unproven} green candidate(s) skipped: not CI-tested as a push to main` : '';
  return {
    run: null,
    note: (candidates.length === 0
      ? 'no later default-branch commit contains the merge'
      : `no green CI run among the ${probed} newest default-branch commit(s) with a CI run containing the merge`) + unprovenNote,
  };
}

/** PAN-5663: row 6 with no required list — every check run on the merge commit counts. */
export async function evaluateAllChecksMainVerify(
  ctx: LifecycleContext,
  mergeCommit: string,
  checks: CommitCheckRuns,
  deps: LaterGreenDeps,
): Promise<{ status: 'pass' | 'miss'; observed: string }> {
  if (allChecksGreen(checks)) {
    return {
      status: 'pass',
      observed: `no main_verify_required_checks set; all ${checks.total} check run(s) on ${mergeCommit} passed (${checks.successful.length} successful)`,
    };
  }
  const primary = allChecksPrimaryObserved(checks, mergeCommit);
  const later = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, { mode: 'all', ranOnMerge: ranCheckNames(checks) }, deps);
  if (later.run) {
    return {
      status: 'pass',
      observed: `${primary}; verified on main by later green CI run ${later.run.sha} containing the merge (every check run passed)`,
    };
  }
  return { status: 'miss', observed: `${primary}; ${later.note}; ${MAIN_VERIFY_SETTING_HINT}` };
}
