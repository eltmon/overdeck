/**
 * DDL of `delivery_timelines` (PAN-7338), applied by `infra.ts` to every
 * database it opens, fresh ones included. Written and read by
 * `src/lib/cloister/delivery-timelines.ts`. Imports nothing, because
 * `infra.ts` imports this module.
 */
export const DELIVERY_TIMELINES_DDL: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS `delivery_timelines` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `issue_id` text NOT NULL, `project_key` text NOT NULL, `repository` text NOT NULL, `pr_number` integer NOT NULL, `way` text NOT NULL, `started_at` integer, `work_started_at` integer, `opened_at` integer NOT NULL, `merged_at` integer NOT NULL, `journaled_at` integer NOT NULL, `recorded_at` integer NOT NULL, `reviewer_ms` integer, `model_ms` integer, `tool_ms` integer, `gate_ms` integer, `gate_running_ms` integer, `gate_waiting_ms` integer, `ci_running_ms` integer, `runner_wait_ms` integer, `review_wait_ms` integer, `still_ms` integer, UNIQUE(`repository`, `pr_number`))',
  'CREATE INDEX IF NOT EXISTS `delivery_timelines_project_idx` ON `delivery_timelines` (`project_key`, `merged_at`)',
  'CREATE INDEX IF NOT EXISTS `delivery_timelines_issue_idx` ON `delivery_timelines` (`issue_id`, `journaled_at`)',
];
