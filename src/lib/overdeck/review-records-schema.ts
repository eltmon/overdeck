/**
 * DDL of the review record tables, applied by `infra.ts` to every database it
 * opens, fresh ones included. Imports nothing, because `infra.ts` imports this
 * module.
 *
 * - `review_run_records` (PAN-5786): review dispatches and verdicts the server
 *   records (`src/lib/cloister/review-run-records.ts`). Merges trust it.
 * - `review_route_decisions` and `review_route_outcomes` (PAN-7867): why each
 *   dispatch got its review mode, and how the run ended
 *   (`src/lib/cloister/review-route-records.ts`). Append-only history for
 *   display; no pipeline, review or merge code reads them.
 * - `local_pipeline_records` (PAN-8021): for an issue of a project that stays on
 *   this computer, the review requests, passed verifications and merges that a
 *   pull request would otherwise show (`src/lib/cloister/local-pipeline-records.ts`).
 *   Its state and its merge trust it.
 * - `strike_person_merges` (PAN-8472): the strikes a person merged with the
 *   Merge button (`src/lib/cloister/strike-person-merges.ts`). The close-out's
 *   review row trusts it.
 */
export const REVIEW_RECORDS_DDL: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS `review_run_records` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `issue_id` text NOT NULL, `run_id` text NOT NULL, `kind` text NOT NULL, `mode` text, `anchor` text, `verdict` text, `unproven` text, `source` text NOT NULL, `recorded_at` integer NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `review_run_records_issue_idx` ON `review_run_records` (`issue_id`, `id`)',
  'CREATE TABLE IF NOT EXISTS `review_route_decisions` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `issue_id` text NOT NULL, `run_id` text, `commit_ref` text, `mode` text NOT NULL, `rule` text NOT NULL, `policy_version` integer NOT NULL, `chosen_roles` text NOT NULL, `skipped_roles` text NOT NULL, `plan_items` text, `workspace_path` text NOT NULL, `decided_at` integer NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `review_route_decisions_issue_idx` ON `review_route_decisions` (`issue_id`, `id`)',
  'CREATE TABLE IF NOT EXISTS `review_route_outcomes` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `decision_id` integer NOT NULL UNIQUE, `verdict` text NOT NULL, `reviewer_done_at` integer NOT NULL, `verdict_at` integer NOT NULL, `reports` text NOT NULL, `pr_url` text)',
  'CREATE TABLE IF NOT EXISTS `local_pipeline_records` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `issue_id` text NOT NULL, `kind` text NOT NULL, `head` text NOT NULL, `target_branch` text NOT NULL, `merge_commit` text, `recorded_at` integer NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `local_pipeline_records_issue_idx` ON `local_pipeline_records` (`issue_id`, `id`)',
  'CREATE TABLE IF NOT EXISTS `strike_person_merges` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `issue_id` text NOT NULL, `pr_number` integer NOT NULL, `recorded_at` integer NOT NULL)',
];
