/**
 * Does a pull request's head branch live in the project's own repository? (PAN-6285)
 *
 * Overdeck binds a PR to an issue by its head branch name (`feature/<issue>`).
 * Anyone can give a branch in a fork that name, so the name counts only when
 * the head repository is the one the PR was read from: the webhook's
 * `repository`, or the repository a listing names. That comparison also holds
 * for a project whose tracked repository is itself a fork, and for a member
 * project's PR; GitHub's own `fork` flag, or the repository the issue id
 * resolves to, would answer wrongly for those two.
 *
 * A PR with no head repository (a deleted fork) counts as a fork. A leaf
 * module: every reader may import it.
 */

/** A repository as a GitHub payload or REST row names it. Check events carry an id and no `full_name`. */
export interface RepositoryRef {
  id?: number | null;
  full_name?: string | null;
}

/** Whether `head` is the repository `own`: by id when both carry one, else by full name in any case. */
export function isOwnRepository(head: RepositoryRef | null | undefined, own: RepositoryRef | null | undefined): boolean {
  if (!head || !own) return false;
  if (head.id != null && own.id != null) return head.id === own.id;
  if (!head.full_name || !own.full_name) return false;
  return head.full_name.toLowerCase() === own.full_name.toLowerCase();
}

/**
 * The `gh pr list` rows whose head branch lives in the listed repository. Read
 * them with `--json …,isCrossRepository`, which GitHub answers by repository
 * id: a renamed repository still matches, and a deleted fork is `true`. It
 * compares with the PR's base repository, so name the project's repository
 * with `--repo`. A row without the field counts as a fork's, so a read that
 * forgot it finds no PR instead of a stranger's. `--head` matches forks too:
 * ask for more than one row, and filter before picking.
 */
export function ownRepositoryRows<T extends { isCrossRepository?: boolean | null }>(rows: readonly T[]): T[] {
  return rows.filter((row) => row.isCrossRepository === false);
}

/**
 * The GitLab merge requests whose source branch lives in the listed project.
 * GitLab reports a deleted fork as a null source project. A row with neither
 * field was not read from the merge request API and is kept.
 */
export function ownProjectMergeRequests<T extends { source_project_id?: number | null; target_project_id?: number | null }>(
  rows: readonly T[],
): T[] {
  return rows.filter((row) => row.source_project_id === undefined || row.source_project_id === row.target_project_id);
}
