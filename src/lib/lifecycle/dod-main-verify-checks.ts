/**
 * PAN-5663: which checks DoD row 6 (main-verify) requires. A project's own
 * `main_verify_required_checks` wins; Overdeck's job names apply only to the
 * eltmon/overdeck repo; any other project with no list uses all-checks mode.
 */
import type { ProjectConfig } from '../projects.js';
import type { CommitCheckRuns } from '../overdeck/pull-requests.js';

export const OVERDECK_MAIN_VERIFY_REQUIRED_CHECKS = ['test', 'lint', 'build (22)', 'reject-planning-paths'];
const OVERDECK_REPO_SLUG = 'eltmon/overdeck';

export const MAIN_VERIFY_SETTING_HINT =
  "to choose which checks count, set main_verify_required_checks in the project's "
  + '~/.overdeck/projects.yaml entry (branch protection on main takes precedence)';

/** Empty result = all-checks mode. */
export function resolveMainVerifyChecks(project: ProjectConfig | null, repoSlug: string | undefined): string[] {
  if (project?.main_verify_required_checks?.length) return project.main_verify_required_checks;
  if (repoSlug?.toLowerCase() === OVERDECK_REPO_SLUG) return OVERDECK_MAIN_VERIFY_REQUIRED_CHECKS;
  return [];
}

/** Names of runs that actually ran (not skipped/neutral), deduplicated. */
export function ranCheckNames(checks: CommitCheckRuns): string[] {
  return [...new Set([...checks.successful, ...checks.failed, ...checks.pending])];
}

/** All-checks mode: ≥1 success, nothing failed, nothing still running. */
export function allChecksGreen(checks: CommitCheckRuns): boolean {
  return checks.successful.length > 0 && checks.failed.length === 0 && checks.pending.length === 0;
}

/** The merge commit's own all-checks outcome text (no hint, no fallback text). */
export function allChecksPrimaryObserved(checks: CommitCheckRuns, commit: string): string {
  const prefix = `no main_verify_required_checks set, so every check run must pass: `;
  if (checks.total === 0) return `${prefix}no check runs reported on ${commit}`;
  if (checks.failed.length > 0) return `${prefix}check runs not successful on ${commit}: ${checks.failed.join(', ')}`;
  if (checks.pending.length > 0) return `${prefix}check runs still running on ${commit}: ${checks.pending.join(', ')}`;
  return `${prefix}no check run on ${commit} concluded success (all skipped or neutral)`;
}
